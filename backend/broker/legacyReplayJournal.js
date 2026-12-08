// flexiWAN SD-WAN software - flexiEdge, flexiManage.
// For more information go to https://flexiwan.com
// Copyright (C) 2026  flexiWAN Ltd.

'use strict';

const crypto = require('crypto');
const os = require('os');
const {
  LEGACY_REPLAY_JOURNAL_STATE_CLAIMED,
  LEGACY_REPLAY_JOURNAL_SCHEMA_VERSION,
  LEGACY_REPLAY_JOURNAL_UNIQUE_INDEX_NAME,
  JOURNAL_WRITE_CONCERN,
  JOURNAL_READ_PREFERENCE,
  JOURNAL_READ_CONCERN,
  ALLOWED_JOURNAL_DOCUMENT_FIELDS,
  hasSecretLikePattern,
  isValidSafeIdentifier,
  isValidCanonicalKueJobId,
  getLegacyReplayJournalModel
} = require('../models/legacyReplayJournal');

// Stage 1 + Stage 2 legacy replay journal store, permit API, and fail-closed runtime helpers.
//
// IMPORTANT SCOPE & HARD OPERATIONAL GATE NOTES:
// - Gated behind default-OFF `brokerLegacyReplayJournalEnabled`
//   (`BROKER_LEGACY_REPLAY_JOURNAL_ENABLED=true`) for scoped `tunnelEndpointReprovision`
//   legacy broker jobs ONLY.
// - HARD GATE BEFORE ENABLING: ALL old/non-journal workers MUST be quiesced out-of-band and
//   the unique `(deploymentNamespace, kueJobId)` index MUST be provisioned in MongoDB
//   (`autoIndex: false`; runtime fails closed whenever the unique index is not verified).
// - Stage 2 does NOT implement recovery side effects or Kue secret scrubbing (separate Stage 3)
//   and does NOT claim full end-to-end replay protection until Stage 3 + quiescence + Phase 5
//   device-side fencing are completed.
// - A confirmed MongoDB unique insert with { w: 'majority', j: true } ALONE grants a
//   caller-owned local permit.
// - Duplicate (E11000) or ANY unknown/unconfirmed write outcome DENIES (permit: null).
// - Matching-owner replay grant is STRICTLY FORBIDDEN: retrying with the same ownerId
//   after a confirmed insert or lost-reply commit ALWAYS denies.
// - Insert-only: no update, release, clear, delete, or TTL API exists. Tombstones are
//   retained permanently.

const JOURNAL_OUTCOMES = Object.freeze({
  GRANTED: 'granted',
  DENIED_DUPLICATE: 'denied_duplicate',
  DENIED_UNKNOWN: 'denied_unknown',
  DENIED_INVALID_INPUT: 'denied_invalid_input'
});

const MAX_PRE_SEND_ATTEMPTS = 3;
const PRE_SEND_ATTEMPTS_HASH_FIELD = 'legacy_pre_send_attempts';

// Single atomic Redis server-side Lua script for bounded pre-send retry counter:
// reads ONLY `legacy_pre_send_attempts` on KEYS[1], applies optional migrated legacy seed,
// and increments strictly up to max_attempts without ever exceeding the cap or touching
// `data` / secret fields. It verifies the Kue key's job ID and existence before any write.
const PRE_SEND_RETRY_COUNTER_LUA_SCRIPT = [
  'local key = KEYS[1]',
  'local field = ARGV[1]',
  'local raw_seed = ARGV[2]',
  'local raw_max = ARGV[3]',
  'local raw_job_id = ARGV[4]',
  'local max_safe = 9007199254740991',
  'if type(key) ~= "string" or string.len(key) == 0 then',
  '  return { "ERR_CONFIG", 0, 0 }',
  'end',
  'if type(raw_job_id) ~= "string" or string.len(raw_job_id) > 16',
  '  or not string.match(raw_job_id, "^[1-9]%d*$") then',
  '  return { "ERR_CONFIG", 0, 0 }',
  'end',
  'local expected_suffix = ":job:" .. raw_job_id',
  'if string.len(key) < string.len(expected_suffix)',
  '  or string.sub(key, -string.len(expected_suffix)) ~= expected_suffix then',
  '  return { "ERR_IDENTITY", 0, 0 }',
  'end',
  'if redis.call("EXISTS", key) ~= 1 then',
  '  return { "ERR_MISSING_JOB", 0, 0 }',
  'end',
  'if field ~= "legacy_pre_send_attempts" then',
  '  return { "ERR_CONFIG", 0, 0 }',
  'end',
  'if type(raw_seed) ~= "string" or string.len(raw_seed) > 16',
  '  or not string.match(raw_seed, "^%d+$") then',
  '  return { "ERR_CONFIG", 0, 0 }',
  'end',
  'if type(raw_max) ~= "string" or string.len(raw_max) > 16',
  '  or not string.match(raw_max, "^%d+$") then',
  '  return { "ERR_CONFIG", 0, 0 }',
  'end',
  'local seed = tonumber(raw_seed)',
  'local max_attempts = tonumber(raw_max)',
  'if not seed or seed < 0 or seed > max_safe or math.floor(seed) ~= seed then',
  '  return { "ERR_CONFIG", 0, 0 }',
  'end',
  'if not max_attempts or max_attempts < 1 or max_attempts > max_safe',
  '  or math.floor(max_attempts) ~= max_attempts then',
  '  return { "ERR_CONFIG", 0, 0 }',
  'end',
  'local raw = redis.call("HGET", key, field)',
  'local persisted = 0',
  'if raw ~= false then',
  '  if type(raw) ~= "string" or string.len(raw) > 16',
  '    or not string.match(raw, "^%d+$") then',
  '    return { "ERR_CORRUPT", 0, 0 }',
  '  end',
  '  persisted = tonumber(raw)',
  '  if not persisted or persisted < 0 or persisted > max_safe',
  '    or math.floor(persisted) ~= persisted then',
  '    return { "ERR_CORRUPT", 0, 0 }',
  '  end',
  'end',
  'local effective = persisted',
  'if seed > effective then',
  '  effective = seed',
  'end',
  'if effective >= max_attempts then',
  '  if persisted < max_attempts then',
  '    local capped = tonumber(redis.call("HINCRBY", key, field, max_attempts - persisted))',
  '    if not capped or capped ~= max_attempts then',
  '      return { "ERR_CORRUPT", 0, 0 }',
  '    end',
  '  end',
  '  return { "DENIED", effective, effective }',
  'end',
  'local delta = (effective - persisted) + 1',
  'local next_attempts = tonumber(redis.call("HINCRBY", key, field, delta))',
  'if not next_attempts or next_attempts ~= (effective + 1)',
  '  or next_attempts > max_attempts then',
  '  return { "ERR_CORRUPT", 0, 0 }',
  'end',
  'return { "ALLOWED", effective, next_attempts }'
].join('\n');

const ALLOWED_ACQUIRE_OPTION_KEYS = Object.freeze([
  'store',
  'deploymentNamespace',
  'kueJobId',
  'ownerId',
  'now'
]);

const ALLOWED_READ_OPTION_KEYS = Object.freeze([
  'store',
  'deploymentNamespace',
  'kueJobId'
]);

const ALLOWED_MINT_OPTION_KEYS = Object.freeze([
  'store',
  'recoveryStore',
  'deploymentNamespace',
  'kueJobId',
  'ownerId',
  'now'
]);

const ALLOWED_DOCUMENT_FIELD_SET = new Set(ALLOWED_JOURNAL_DOCUMENT_FIELDS);

// In-process registry of authentic local permits minted solely by confirmed inserts.
// WeakSet ensures zero memory leak when callers discard completed permits.
const mintedLocalPermits = new WeakSet();

function buildDefaultOwnerId () {
  const rawHost = String(os.hostname() || 'broker')
    .replace(/[^A-Za-z0-9._-]/g, '-')
    .replace(/\.{2,}/g, '.')
    .replace(/^[^A-Za-z0-9]+/, '')
    .slice(0, 48) || 'broker';
  return `broker:${rawHost}:${process.pid}:${crypto.randomBytes(6).toString('hex')}`;
}

const DEFAULT_OWNER_ID = buildDefaultOwnerId();

const runtime = {
  store: null,
  preSendAttemptStore: null,
  configs: null,
  deploymentNamespace: null,
  ownerId: DEFAULT_OWNER_ID
};

function configureRuntime ({
  store = null,
  preSendAttemptStore = null,
  configs = null,
  deploymentNamespace = null,
  ownerId = DEFAULT_OWNER_ID
} = {}) {
  runtime.store = store;
  runtime.preSendAttemptStore = preSendAttemptStore;
  runtime.configs = configs;
  runtime.deploymentNamespace = deploymentNamespace;
  runtime.ownerId = ownerId || DEFAULT_OWNER_ID;
}

function resetRuntime () {
  runtime.store = null;
  runtime.preSendAttemptStore = null;
  runtime.configs = null;
  runtime.deploymentNamespace = null;
  runtime.ownerId = DEFAULT_OWNER_ID;
}

function resolveConfigs (configsObj = null) {
  if (configsObj && typeof configsObj.get === 'function') return configsObj;
  if (runtime.configs && typeof runtime.configs.get === 'function') return runtime.configs;
  return require('../configs')();
}

function isLegacyReplayJournalFlagEnabled (configsObj = null) {
  const cfg = resolveConfigs(configsObj);
  if (!cfg || typeof cfg.get !== 'function') return false;
  return cfg.get('brokerLegacyReplayJournalEnabled', 'boolean') === true;
}

function resolveDeploymentNamespace (configsObj = null) {
  if (runtime.deploymentNamespace !== null && runtime.deploymentNamespace !== undefined) {
    return normalizeDeploymentNamespace(runtime.deploymentNamespace);
  }
  const cfg = resolveConfigs(configsObj);
  const explicit = cfg && typeof cfg.get === 'function'
    ? cfg.get('brokerLegacyReplayJournalNamespace')
    : '';
  if (typeof explicit === 'string' && explicit.trim().length > 0) {
    return normalizeDeploymentNamespace(explicit.trim());
  }
  const kuePrefix = cfg && typeof cfg.get === 'function' ? cfg.get('kuePrefix') : '';
  const envName = cfg && typeof cfg.get === 'function' ? cfg.get('environment') : '';
  const safePrefix = typeof kuePrefix === 'string' ? kuePrefix.trim() : '';
  if (!safePrefix) {
    throw new LegacyReplayJournalError(
      'Unable to derive legacy replay journal deploymentNamespace: kuePrefix is missing',
      {
        code: 'INVALID_DEPLOYMENT_NAMESPACE',
        status: 503,
        outcome: JOURNAL_OUTCOMES.DENIED_INVALID_INPUT
      }
    );
  }
  const safeEnv = typeof envName === 'string' && envName.trim().length > 0
    ? envName.trim()
    : 'default';
  return normalizeDeploymentNamespace(`${safeEnv}:${safePrefix}`);
}

function resolveOwnerId (override = null) {
  const candidate = override !== null && override !== undefined
    ? override
    : runtime.ownerId;
  return normalizeOwnerId(candidate);
}

class LegacyReplayJournalError extends Error {
  constructor (message, {
    code = 'LEGACY_REPLAY_JOURNAL_ERROR',
    status = 503,
    outcome = JOURNAL_OUTCOMES.DENIED_UNKNOWN,
    causeCode = null
  } = {}) {
    super(message);
    this.name = 'LegacyReplayJournalError';
    this.code = code;
    this.status = status;
    this.outcome = outcome;
    this.granted = false;
    this.permit = null;
    this.retrySafe = false;
    if (causeCode !== null) {
      this.causeCode = causeCode;
    }
  }
}

function assertPlainOptionsObject (options, allowedKeys) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw new LegacyReplayJournalError('Journal options must be a plain object', {
      code: 'INVALID_JOURNAL_OPTIONS',
      status: 400,
      outcome: JOURNAL_OUTCOMES.DENIED_INVALID_INPUT
    });
  }
  const proto = Object.getPrototypeOf(options);
  if (proto !== Object.prototype && proto !== null) {
    throw new LegacyReplayJournalError('Journal options must be a plain object', {
      code: 'INVALID_JOURNAL_OPTIONS',
      status: 400,
      outcome: JOURNAL_OUTCOMES.DENIED_INVALID_INPUT
    });
  }
  const allowedSet = new Set(allowedKeys);
  const ownKeys = Object.keys(options);
  for (let i = 0; i < ownKeys.length; i += 1) {
    const key = ownKeys[i];
    if (!allowedSet.has(key)) {
      throw new LegacyReplayJournalError(
        `Unexpected or forbidden journal field "${key}" rejected`,
        {
          code: 'FORBIDDEN_JOURNAL_FIELD',
          status: 400,
          outcome: JOURNAL_OUTCOMES.DENIED_INVALID_INPUT
        }
      );
    }
  }
}

function assertNoSecretLikeValue (value, fieldName) {
  if (typeof value === 'string' && hasSecretLikePattern(value)) {
    throw new LegacyReplayJournalError(
      `${fieldName} must not contain secret-like values`,
      {
        code: 'SECRET_LIKE_VALUE_REJECTED',
        status: 400,
        outcome: JOURNAL_OUTCOMES.DENIED_INVALID_INPUT
      }
    );
  }
}

function normalizeDeploymentNamespace (value) {
  if (typeof value !== 'string') {
    throw new LegacyReplayJournalError('deploymentNamespace must be a non-empty string', {
      code: 'INVALID_DEPLOYMENT_NAMESPACE',
      status: 400,
      outcome: JOURNAL_OUTCOMES.DENIED_INVALID_INPUT
    });
  }
  assertNoSecretLikeValue(value, 'deploymentNamespace');
  if (!isValidSafeIdentifier(value)) {
    throw new LegacyReplayJournalError(
      'deploymentNamespace is blank or malformed',
      {
        code: 'INVALID_DEPLOYMENT_NAMESPACE',
        status: 400,
        outcome: JOURNAL_OUTCOMES.DENIED_INVALID_INPUT
      }
    );
  }
  return value;
}

function normalizeKueJobId (value) {
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value < 1) {
      throw new LegacyReplayJournalError(
        'kueJobId must be a canonical positive integer',
        {
          code: 'INVALID_KUE_JOB_ID',
          status: 400,
          outcome: JOURNAL_OUTCOMES.DENIED_INVALID_INPUT
        }
      );
    }
    return String(value);
  }
  if (typeof value === 'string') {
    assertNoSecretLikeValue(value, 'kueJobId');
    if (isValidCanonicalKueJobId(value)) {
      return value;
    }
  }
  throw new LegacyReplayJournalError(
    'kueJobId is blank or malformed',
    {
      code: 'INVALID_KUE_JOB_ID',
      status: 400,
      outcome: JOURNAL_OUTCOMES.DENIED_INVALID_INPUT
    }
  );
}

function normalizeOwnerId (value) {
  if (typeof value !== 'string') {
    throw new LegacyReplayJournalError('ownerId must be a non-empty string', {
      code: 'INVALID_OWNER_ID',
      status: 400,
      outcome: JOURNAL_OUTCOMES.DENIED_INVALID_INPUT
    });
  }
  assertNoSecretLikeValue(value, 'ownerId');
  if (!isValidSafeIdentifier(value)) {
    throw new LegacyReplayJournalError(
      'ownerId is blank or malformed',
      {
        code: 'INVALID_OWNER_ID',
        status: 400,
        outcome: JOURNAL_OUTCOMES.DENIED_INVALID_INPUT
      }
    );
  }
  return value;
}

function normalizeTimestamp (now) {
  if (now === undefined) {
    return new Date();
  }
  if (!(now instanceof Date) || Number.isNaN(now.getTime())) {
    throw new LegacyReplayJournalError('now must be a valid Date instance', {
      code: 'INVALID_TIMESTAMP',
      status: 400,
      outcome: JOURNAL_OUTCOMES.DENIED_INVALID_INPUT
    });
  }
  return new Date(now.getTime());
}

function getJournalStore (override) {
  if (override !== undefined) {
    return override;
  }
  if (runtime.store !== null) {
    return runtime.store;
  }
  return getLegacyReplayJournalModel();
}

function isValidUniqueJournalIndexSpec (idx) {
  if (!idx || typeof idx !== 'object') return false;
  if (idx.unique !== true) return false;
  if (!idx.key || typeof idx.key !== 'object' || Array.isArray(idx.key)) return false;
  const keyNames = Object.keys(idx.key);
  if (
    keyNames.length !== 2 ||
    keyNames[0] !== 'deploymentNamespace' ||
    keyNames[1] !== 'kueJobId'
  ) {
    return false;
  }
  if (idx.key.deploymentNamespace !== 1 || idx.key.kueJobId !== 1) return false;
  if (idx.partialFilterExpression !== undefined) return false;
  if (idx.sparse === true) return false;
  if (idx.expireAfterSeconds !== undefined && idx.expireAfterSeconds !== null) return false;
  return true;
}

/**
 * Verifies at runtime (read-only; NEVER auto-creates indexes) that the MongoDB collection
 * backing `LegacyReplayJournal` has a real non-partial, non-sparse unique compound index on
 * `{ deploymentNamespace: 1, kueJobId: 1 }` and zero TTL indexes. Fails closed otherwise.
 *
 * @async
 * @param  {Object} [options]
 * @param  {Object} [options.store]
 * @return {Promise<{verified: boolean, indexName: string}>}
 */
async function verifyLegacyReplayJournalUniqueIndex ({ store } = {}) {
  const resolvedStore = getJournalStore(store);
  if (!resolvedStore) {
    throw new LegacyReplayJournalError(
      'Legacy replay journal store is unavailable for unique index verification',
      {
        code: 'JOURNAL_STORE_UNAVAILABLE',
        status: 503,
        outcome: JOURNAL_OUTCOMES.DENIED_UNKNOWN
      }
    );
  }

  let indexList;
  try {
    if (resolvedStore.collection && typeof resolvedStore.collection.indexes === 'function') {
      indexList = await resolvedStore.collection.indexes();
    } else if (typeof resolvedStore.listIndexes === 'function') {
      indexList = await resolvedStore.listIndexes();
    } else if (
      resolvedStore.collection &&
      typeof resolvedStore.collection.listIndexes === 'function'
    ) {
      const cursor = resolvedStore.collection.listIndexes();
      indexList = cursor && typeof cursor.toArray === 'function'
        ? await cursor.toArray()
        : await cursor;
    } else {
      throw new LegacyReplayJournalError(
        'Legacy replay journal store does not expose read-only index inspection; failing closed',
        {
          code: 'JOURNAL_INDEX_VERIFICATION_UNSUPPORTED',
          status: 503,
          outcome: JOURNAL_OUTCOMES.DENIED_UNKNOWN
        }
      );
    }
  } catch (err) {
    if (err instanceof LegacyReplayJournalError) {
      throw err;
    }
    throw new LegacyReplayJournalError(
      'Legacy replay journal unique index verification failed; failing closed',
      {
        code: 'JOURNAL_UNIQUE_INDEX_UNVERIFIED',
        status: 503,
        outcome: JOURNAL_OUTCOMES.DENIED_UNKNOWN,
        causeCode: classifyReadFailure(err)
      }
    );
  }

  if (!Array.isArray(indexList)) {
    throw new LegacyReplayJournalError(
      'Legacy replay journal index inspection returned invalid response; failing closed',
      {
        code: 'JOURNAL_UNIQUE_INDEX_UNVERIFIED',
        status: 503,
        outcome: JOURNAL_OUTCOMES.DENIED_UNKNOWN
      }
    );
  }

  let uniqueIndex = null;
  for (let i = 0; i < indexList.length; i += 1) {
    const idx = indexList[i];
    if (
      idx &&
      typeof idx === 'object' &&
      idx.expireAfterSeconds !== undefined &&
      idx.expireAfterSeconds !== null
    ) {
      throw new LegacyReplayJournalError(
        'Forbidden TTL index detected on legacy replay journal collection; failing closed',
        {
          code: 'JOURNAL_TTL_INDEX_FORBIDDEN',
          status: 503,
          outcome: JOURNAL_OUTCOMES.DENIED_UNKNOWN
        }
      );
    }
    if (!uniqueIndex && isValidUniqueJournalIndexSpec(idx)) {
      uniqueIndex = idx;
    }
  }

  if (!uniqueIndex) {
    throw new LegacyReplayJournalError(
      'Required unique index { deploymentNamespace: 1, kueJobId: 1 } is missing on legacy ' +
      'replay journal collection (autoIndex is false); failing closed',
      {
        code: 'JOURNAL_UNIQUE_INDEX_MISSING',
        status: 503,
        outcome: JOURNAL_OUTCOMES.DENIED_UNKNOWN
      }
    );
  }

  return Object.freeze({
    verified: true,
    indexName: typeof uniqueIndex.name === 'string'
      ? uniqueIndex.name
      : LEGACY_REPLAY_JOURNAL_UNIQUE_INDEX_NAME
  });
}

function isDuplicateKeyError (err) {
  if (!err || typeof err !== 'object') return false;
  if (err.code === 11000) return true;
  if (err.cause && typeof err.cause === 'object' && err.cause.code === 11000) return true;
  if (Array.isArray(err.writeErrors) && err.writeErrors.some((w) => w && w.code === 11000)) {
    return true;
  }
  return false;
}

function classifyWriteFailure (err) {
  if (!err || typeof err !== 'object') return 'WRITE_OUTCOME_UNKNOWN';
  if (
    err.name === 'MongoWriteConcernError' ||
    Boolean(err.writeConcernError) ||
    err.code === 64 ||
    err.code === 100
  ) {
    return 'WRITE_CONCERN_ERROR';
  }
  if (
    err.name === 'MongoNetworkTimeoutError' ||
    err.code === 'ETIMEDOUT' ||
    err.code === 50
  ) {
    return 'NETWORK_TIMEOUT_ERROR';
  }
  if (
    err.name === 'MongoNetworkError' ||
    err.code === 'ECONNRESET' ||
    err.code === 'ECONNREFUSED' ||
    err.code === 'EPIPE'
  ) {
    return 'NETWORK_ERROR';
  }
  if (
    err.name === 'MongoServerSelectionError' ||
    err.name === 'MongoNotPrimaryError' ||
    err.code === 10107 ||
    err.code === 13435
  ) {
    return 'SERVER_SELECTION_ERROR';
  }
  if (err.name === 'ValidationError' || err.name === 'StrictModeError') {
    return 'VALIDATION_ERROR';
  }
  return 'WRITE_OUTCOME_UNKNOWN';
}

function classifyReadFailure (err) {
  if (!err || typeof err !== 'object') return 'READ_FAILED';
  if (
    err.name === 'MongoNetworkTimeoutError' ||
    err.code === 'ETIMEDOUT' ||
    err.code === 50
  ) {
    return 'NETWORK_TIMEOUT_ERROR';
  }
  if (
    err.name === 'MongoNetworkError' ||
    err.code === 'ECONNRESET' ||
    err.code === 'ECONNREFUSED'
  ) {
    return 'NETWORK_ERROR';
  }
  if (
    err.name === 'MongoServerSelectionError' ||
    err.name === 'MongoNotPrimaryError' ||
    err.code === 10107 ||
    err.code === 13435
  ) {
    return 'NOT_PRIMARY_OR_UNAVAILABLE';
  }
  if (err.code === 148 || err.name === 'MongoReadConcernError') {
    return 'READ_CONCERN_ERROR';
  }
  return 'READ_FAILED';
}

function toPlainObject (doc) {
  if (!doc || typeof doc !== 'object') return null;
  if (typeof doc.toObject === 'function') {
    return doc.toObject({ depopulate: true });
  }
  return doc;
}

function validateStoredTombstone (rawDoc, {
  expectedNamespace = null,
  expectedJobId = null,
  expectedOwnerId = null
} = {}) {
  const plain = toPlainObject(rawDoc);
  if (!plain || typeof plain !== 'object' || Array.isArray(plain)) {
    return null;
  }
  const keys = Object.keys(plain);
  for (let i = 0; i < keys.length; i += 1) {
    if (!ALLOWED_DOCUMENT_FIELD_SET.has(keys[i])) {
      return null;
    }
  }
  if (!isValidSafeIdentifier(plain.deploymentNamespace)) return null;
  if (!isValidCanonicalKueJobId(plain.kueJobId)) return null;
  if (!isValidSafeIdentifier(plain.ownerId)) return null;
  if (plain.status !== LEGACY_REPLAY_JOURNAL_STATE_CLAIMED) return null;
  if (plain.schemaVersion !== LEGACY_REPLAY_JOURNAL_SCHEMA_VERSION) return null;

  const createdAt = plain.createdAt instanceof Date
    ? new Date(plain.createdAt.getTime())
    : null;
  if (!createdAt || Number.isNaN(createdAt.getTime())) return null;

  if (expectedNamespace !== null && plain.deploymentNamespace !== expectedNamespace) return null;
  if (expectedJobId !== null && plain.kueJobId !== expectedJobId) return null;
  if (expectedOwnerId !== null && plain.ownerId !== expectedOwnerId) return null;

  return Object.freeze({
    deploymentNamespace: plain.deploymentNamespace,
    kueJobId: plain.kueJobId,
    ownerId: plain.ownerId,
    status: plain.status,
    schemaVersion: plain.schemaVersion,
    createdAt
  });
}

/**
 * Attempts a single insert-only tombstone claim in MongoDB with `{ w: 'majority', j: true }`.
 *
 * - Confirmed insert ALONE mints and returns a caller-owned local permit (`granted: true`).
 * - Duplicate key (`E11000`) ALWAYS denies (`granted: false, outcome: 'denied_duplicate',
 *   permit: null`) — NEVER grants a matching-owner replay.
 * - Any write outage, writeConcern error, network error, lost reply, or unconfirmed insert
 *   response ALWAYS denies (`granted: false, outcome: 'denied_unknown', ambiguous: true,
 *   permit: null`) without persisting or echoing raw error text.
 * - Blank/malformed IDs, forbidden/extra fields, or unavailable store fail closed by throwing
 *   `LegacyReplayJournalError` before any DB write.
 *
 * @async
 * @param  {Object} options
 * @param  {Object} [options.store]                Mongoose model / compatible store override
 * @param  {string} options.deploymentNamespace    Non-empty safe deployment namespace
 * @param  {string|number} options.kueJobId        Canonical positive integer Kue job ID
 * @param  {string} options.ownerId                Non-empty safe caller/worker identifier
 * @param  {Date}   [options.now]                  Optional deterministic timestamp
 * @return {Promise<Object>}                       Frozen permit acquisition decision
 */
async function acquireLegacyReplayPermit (options) {
  assertPlainOptionsObject(options, ALLOWED_ACQUIRE_OPTION_KEYS);

  const safeNamespace = normalizeDeploymentNamespace(options.deploymentNamespace);
  const safeJobId = normalizeKueJobId(options.kueJobId);
  const safeOwnerId = normalizeOwnerId(options.ownerId);
  const resolvedNow = normalizeTimestamp(options.now);

  const resolvedStore = getJournalStore(options.store);
  if (!resolvedStore || typeof resolvedStore.create !== 'function') {
    throw new LegacyReplayJournalError(
      'Legacy replay journal store with create() is required',
      {
        code: 'JOURNAL_STORE_UNAVAILABLE',
        status: 503,
        outcome: JOURNAL_OUTCOMES.DENIED_UNKNOWN
      }
    );
  }

  const tombstoneDoc = {
    deploymentNamespace: safeNamespace,
    kueJobId: safeJobId,
    ownerId: safeOwnerId,
    status: LEGACY_REPLAY_JOURNAL_STATE_CLAIMED,
    schemaVersion: LEGACY_REPLAY_JOURNAL_SCHEMA_VERSION,
    createdAt: resolvedNow
  };

  let createdList;
  try {
    createdList = await resolvedStore.create([tombstoneDoc], {
      writeConcern: {
        w: JOURNAL_WRITE_CONCERN.w,
        j: JOURNAL_WRITE_CONCERN.j
      }
    });
  } catch (err) {
    if (isDuplicateKeyError(err)) {
      return Object.freeze({
        granted: false,
        outcome: JOURNAL_OUTCOMES.DENIED_DUPLICATE,
        reason: 'duplicate_tombstone',
        ambiguous: false,
        retrySafe: false,
        permit: null
      });
    }
    return Object.freeze({
      granted: false,
      outcome: JOURNAL_OUTCOMES.DENIED_UNKNOWN,
      reason: 'write_outcome_unknown',
      ambiguous: true,
      retrySafe: false,
      permit: null,
      errorCode: classifyWriteFailure(err)
    });
  }

  if (!Array.isArray(createdList) || createdList.length !== 1) {
    return Object.freeze({
      granted: false,
      outcome: JOURNAL_OUTCOMES.DENIED_UNKNOWN,
      reason: 'unconfirmed_insert_response',
      ambiguous: true,
      retrySafe: false,
      permit: null,
      errorCode: 'UNCONFIRMED_INSERT'
    });
  }

  const tombstone = validateStoredTombstone(createdList[0], {
    expectedNamespace: safeNamespace,
    expectedJobId: safeJobId,
    expectedOwnerId: safeOwnerId
  });
  if (!tombstone) {
    return Object.freeze({
      granted: false,
      outcome: JOURNAL_OUTCOMES.DENIED_UNKNOWN,
      reason: 'unconfirmed_insert_response',
      ambiguous: true,
      retrySafe: false,
      permit: null,
      errorCode: 'UNCONFIRMED_INSERT'
    });
  }

  const permit = Object.freeze({
    permitId: crypto.randomUUID(),
    deploymentNamespace: safeNamespace,
    kueJobId: safeJobId,
    ownerId: safeOwnerId,
    acquiredAt: new Date(resolvedNow.getTime()),
    localOnly: true
  });
  mintedLocalPermits.add(permit);

  return Object.freeze({
    granted: true,
    outcome: JOURNAL_OUTCOMES.GRANTED,
    reason: 'confirmed_insert',
    ambiguous: false,
    retrySafe: false,
    permit,
    tombstone
  });
}

/**
 * Performs a primary-majority read of a legacy replay journal tombstone.
 * Fails closed (throws `LegacyReplayJournalError`) on read outages, missing primary/majority
 * query support, invalid inputs, or corrupt/unexpected fields. NEVER grants a permit.
 *
 * @async
 * @param  {Object} options
 * @param  {Object} [options.store]                Mongoose model / compatible store override
 * @param  {string} options.deploymentNamespace    Non-empty safe deployment namespace
 * @param  {string|number} options.kueJobId        Canonical positive integer Kue job ID
 * @return {Promise<{exists: boolean, tombstone: Object|null}>}
 */
async function readLegacyReplayTombstone (options) {
  assertPlainOptionsObject(options, ALLOWED_READ_OPTION_KEYS);

  const safeNamespace = normalizeDeploymentNamespace(options.deploymentNamespace);
  const safeJobId = normalizeKueJobId(options.kueJobId);

  const resolvedStore = getJournalStore(options.store);
  if (!resolvedStore || typeof resolvedStore.findOne !== 'function') {
    throw new LegacyReplayJournalError(
      'Legacy replay journal store with findOne() is required',
      {
        code: 'JOURNAL_STORE_UNAVAILABLE',
        status: 503,
        outcome: JOURNAL_OUTCOMES.DENIED_UNKNOWN
      }
    );
  }

  let rawDoc;
  try {
    const query = resolvedStore.findOne({
      deploymentNamespace: safeNamespace,
      kueJobId: safeJobId
    });
    if (
      !query ||
      typeof query.read !== 'function' ||
      typeof query.readConcern !== 'function'
    ) {
      throw new LegacyReplayJournalError(
        'Legacy replay journal store query must support primary read preference ' +
        'and majority readConcern',
        {
          code: 'JOURNAL_READ_CONCERN_UNSUPPORTED',
          status: 503,
          outcome: JOURNAL_OUTCOMES.DENIED_UNKNOWN
        }
      );
    }
    const primaryQuery = query.read(JOURNAL_READ_PREFERENCE) || query;
    const majorityQuery = primaryQuery.readConcern(JOURNAL_READ_CONCERN.level) || primaryQuery;
    rawDoc = typeof majorityQuery.lean === 'function'
      ? await majorityQuery.lean()
      : await majorityQuery;
  } catch (err) {
    if (err instanceof LegacyReplayJournalError) {
      throw err;
    }
    throw new LegacyReplayJournalError(
      'Legacy replay journal read failed; failing closed',
      {
        code: 'JOURNAL_READ_FAILED',
        status: 503,
        outcome: JOURNAL_OUTCOMES.DENIED_UNKNOWN,
        causeCode: classifyReadFailure(err)
      }
    );
  }

  if (rawDoc === null || rawDoc === undefined) {
    return Object.freeze({ exists: false, tombstone: null });
  }

  const tombstone = validateStoredTombstone(rawDoc, {
    expectedNamespace: safeNamespace,
    expectedJobId: safeJobId
  });
  if (!tombstone) {
    throw new LegacyReplayJournalError(
      'Legacy replay journal tombstone record failed integrity validation; failing closed',
      {
        code: 'JOURNAL_RECORD_CORRUPT',
        status: 503,
        outcome: JOURNAL_OUTCOMES.DENIED_UNKNOWN
      }
    );
  }

  return Object.freeze({
    exists: true,
    tombstone
  });
}

/**
 * Mints a local permit only after a committed recovery claim exists.
 *
 * This is the Stage 2/Stage 3 bridge candidate: it requires BOTH a confirmable journal tombstone
 * owned by this caller and an `armed` recovery record with `permitMintedAt: null`. The recovery
 * CAS sets `permitMintedAt` with majority+j, so a permit can be minted at most once. The permit is
 * added to the in-process registry only after the CAS succeeds; no permit is returned on read,
 * CAS, or write uncertainty.
 *
 * @param  {Object} options
 * @param  {Object} [options.store]                Journal model / compatible store
 * @param  {Object} options.recoveryStore          Recovery model / compatible store
 * @param  {string} options.deploymentNamespace
 * @param  {string|number} options.kueJobId
 * @param  {string} options.ownerId
 * @param  {Date} [options.now]
 * @return {Promise<Object>}                       Frozen permit decision
 */
async function mintLegacyReplayPermitForCommittedClaim (options) {
  assertPlainOptionsObject(options, ALLOWED_MINT_OPTION_KEYS);

  const safeNamespace = normalizeDeploymentNamespace(options.deploymentNamespace);
  const safeJobId = normalizeKueJobId(options.kueJobId);
  const safeOwnerId = normalizeOwnerId(options.ownerId);
  const resolvedNow = normalizeTimestamp(options.now);

  const resolvedStore = getJournalStore(options.store);
  if (!resolvedStore || typeof resolvedStore.findOne !== 'function') {
    throw new LegacyReplayJournalError(
      'Legacy replay journal store with findOne() is required',
      {
        code: 'JOURNAL_STORE_UNAVAILABLE',
        status: 503,
        outcome: JOURNAL_OUTCOMES.DENIED_UNKNOWN
      }
    );
  }
  const recoveryStore = options.recoveryStore;
  if (!recoveryStore || typeof recoveryStore.findOneAndUpdate !== 'function') {
    throw new LegacyReplayJournalError(
      'Recovery store with findOneAndUpdate() is required to mint a recovery permit',
      {
        code: 'RECOVERY_STORE_UNAVAILABLE',
        status: 503,
        outcome: JOURNAL_OUTCOMES.DENIED_UNKNOWN
      }
    );
  }

  // Real Mongoose models must share the same mainDB transaction connection.
  if (
    resolvedStore.db !== undefined &&
    recoveryStore.db !== undefined &&
    resolvedStore.db !== recoveryStore.db
  ) {
    throw new LegacyReplayJournalError(
      'Recovery and journal models must share the same mainDB transaction connection',
      {
        code: 'RECOVERY_CONNECTION_MISMATCH',
        status: 503,
        outcome: JOURNAL_OUTCOMES.DENIED_UNKNOWN
      }
    );
  }

  const tombstoneResult = await readLegacyReplayTombstone({
    store: resolvedStore,
    deploymentNamespace: safeNamespace,
    kueJobId: safeJobId
  });
  if (!tombstoneResult.exists) {
    return Object.freeze({
      granted: false,
      outcome: JOURNAL_OUTCOMES.DENIED_DUPLICATE,
      reason: 'missing_journal_tombstone',
      ambiguous: false,
      retrySafe: false,
      permit: null
    });
  }
  if (tombstoneResult.tombstone.ownerId !== safeOwnerId) {
    return Object.freeze({
      granted: false,
      outcome: JOURNAL_OUTCOMES.DENIED_DUPLICATE,
      reason: 'journal_owner_mismatch',
      ambiguous: false,
      retrySafe: false,
      permit: null
    });
  }

  let mintedRecovery;
  try {
    mintedRecovery = await recoveryStore.findOneAndUpdate(
      {
        deploymentNamespace: safeNamespace,
        kueJobId: safeJobId,
        ownerExecutionToken: safeOwnerId,
        status: 'armed',
        permitMintedAt: null
      },
      { $set: { permitMintedAt: new Date(resolvedNow.getTime()) } },
      {
        new: true,
        runValidators: true,
        writeConcern: {
          w: JOURNAL_WRITE_CONCERN.w,
          j: JOURNAL_WRITE_CONCERN.j
        }
      }
    );
  } catch (err) {
    return Object.freeze({
      granted: false,
      outcome: JOURNAL_OUTCOMES.DENIED_UNKNOWN,
      reason: 'permit_mint_write_unknown',
      ambiguous: true,
      retrySafe: false,
      permit: null,
      errorCode: classifyWriteFailure(err)
    });
  }

  if (!mintedRecovery) {
    return Object.freeze({
      granted: false,
      outcome: JOURNAL_OUTCOMES.DENIED_DUPLICATE,
      reason: 'recovery_not_armed_or_already_minted',
      ambiguous: false,
      retrySafe: false,
      permit: null
    });
  }

  const permit = Object.freeze({
    permitId: crypto.randomUUID(),
    deploymentNamespace: safeNamespace,
    kueJobId: safeJobId,
    ownerId: safeOwnerId,
    acquiredAt: new Date(resolvedNow.getTime()),
    localOnly: true
  });
  mintedLocalPermits.add(permit);

  return Object.freeze({
    granted: true,
    outcome: JOURNAL_OUTCOMES.GRANTED,
    reason: 'committed_recovery_claim',
    ambiguous: false,
    retrySafe: false,
    permit,
    tombstone: tombstoneResult.tombstone
  });
}

/**
 * Verifies that `permit` is a genuine caller-owned local permit minted in this process by a
 * confirmed insert for the exact `(deploymentNamespace, kueJobId, ownerId)`.
 *
 * @param  {Object} permit
 * @param  {Object} expected
 * @param  {string} expected.deploymentNamespace
 * @param  {string|number} expected.kueJobId
 * @param  {string} expected.ownerId
 * @return {boolean}
 */
function isAuthenticLocalPermit (permit, expected = null) {
  if (!permit || typeof permit !== 'object') return false;
  if (!mintedLocalPermits.has(permit)) return false;
  if (permit.localOnly !== true) return false;
  if (!expected || typeof expected !== 'object') return false;

  try {
    const safeNamespace = normalizeDeploymentNamespace(expected.deploymentNamespace);
    const safeJobId = normalizeKueJobId(expected.kueJobId);
    const safeOwnerId = normalizeOwnerId(expected.ownerId);
    return (
      permit.deploymentNamespace === safeNamespace &&
      permit.kueJobId === safeJobId &&
      permit.ownerId === safeOwnerId
    );
  } catch (_err) {
    return false;
  }
}

function execRedisHashCommand (client, methodName, args) {
  return new Promise((resolve, reject) => {
    if (!client || typeof client[methodName] !== 'function') {
      return reject(new LegacyReplayJournalError(
        `Pre-send retry counter Redis client missing ${methodName}()`,
        {
          code: 'PRE_SEND_RETRY_COUNTER_UNAVAILABLE',
          status: 503,
          outcome: JOURNAL_OUTCOMES.DENIED_UNKNOWN
        }
      ));
    }
    let settled = false;
    const finish = (err, res) => {
      if (settled) return;
      settled = true;
      if (err) return reject(err);
      return resolve(res);
    };
    try {
      const ret = client[methodName](...args, finish);
      if (ret && typeof ret.then === 'function') {
        ret.then((res) => finish(null, res), (err) => finish(err));
      }
    } catch (syncErr) {
      finish(syncErr);
    }
  });
}

function hasRedisAtomicCounterApi (candidate) {
  return Boolean(
    candidate &&
    typeof candidate === 'object' &&
    typeof candidate.eval === 'function'
  );
}

function resolvePreSendAttemptClient ({ store, job, fallbackClients } = {}) {
  if (store !== undefined && store !== null) {
    if (!hasRedisAtomicCounterApi(store)) {
      throw new LegacyReplayJournalError(
        'Configured pre-send retry counter store does not support atomic Redis Lua EVAL',
        {
          code: 'PRE_SEND_RETRY_COUNTER_UNAVAILABLE',
          status: 503,
          outcome: JOURNAL_OUTCOMES.DENIED_UNKNOWN
        }
      );
    }
    return store;
  }
  if (runtime.preSendAttemptStore !== null) {
    if (!hasRedisAtomicCounterApi(runtime.preSendAttemptStore)) {
      throw new LegacyReplayJournalError(
        'Configured runtime pre-send retry counter store does not support atomic Redis Lua EVAL',
        {
          code: 'PRE_SEND_RETRY_COUNTER_UNAVAILABLE',
          status: 503,
          outcome: JOURNAL_OUTCOMES.DENIED_UNKNOWN
        }
      );
    }
    return runtime.preSendAttemptStore;
  }
  const candidates = [
    job && job.client,
    ...(Array.isArray(fallbackClients) ? fallbackClients : [])
  ];
  for (let i = 0; i < candidates.length; i += 1) {
    if (hasRedisAtomicCounterApi(candidates[i])) {
      return candidates[i];
    }
  }
  throw new LegacyReplayJournalError(
    'No Redis client with atomic Lua EVAL available for pre-send retry counter; failing closed',
    {
      code: 'PRE_SEND_RETRY_COUNTER_UNAVAILABLE',
      status: 503,
      outcome: JOURNAL_OUTCOMES.DENIED_UNKNOWN
    }
  );
}

function resolvePreSendAttemptKey (client, kueJobId, configsObj = null) {
  const safeJobId = normalizeKueJobId(kueJobId);
  if (client && typeof client.getKey === 'function') {
    const derivedKey = client.getKey(`job:${safeJobId}`);
    if (
      typeof derivedKey === 'string' &&
      derivedKey.trim().length > 0 &&
      !hasSecretLikePattern(derivedKey)
    ) {
      return derivedKey;
    }
  }
  const cfg = resolveConfigs(configsObj);
  const rawPrefix = cfg && typeof cfg.get === 'function' ? cfg.get('kuePrefix') : '';
  const safePrefix = typeof rawPrefix === 'string' ? rawPrefix.trim() : '';
  if (!safePrefix || hasSecretLikePattern(safePrefix) || !isValidSafeIdentifier(safePrefix)) {
    throw new LegacyReplayJournalError(
      'Unable to derive stable Kue job key for pre-send retry counter: kuePrefix is invalid',
      {
        code: 'PRE_SEND_RETRY_COUNTER_INVALID_KEY',
        status: 503,
        outcome: JOURNAL_OUTCOMES.DENIED_UNKNOWN
      }
    );
  }
  return `${safePrefix}:job:${safeJobId}`;
}

function parseLuaCounterInt (rawValue) {
  if (typeof rawValue === 'number') {
    if (Number.isSafeInteger(rawValue) && rawValue >= 0) {
      return rawValue;
    }
  } else if (typeof rawValue === 'string' && /^\d+$/.test(rawValue)) {
    const parsed = Number(rawValue);
    if (Number.isSafeInteger(parsed) && parsed >= 0) {
      return parsed;
    }
  }
  throw new LegacyReplayJournalError(
    'Persisted pre-send retry counter is corrupt; failing closed',
    {
      code: 'PRE_SEND_RETRY_COUNTER_CORRUPT',
      status: 503,
      outcome: JOURNAL_OUTCOMES.DENIED_UNKNOWN
    }
  );
}

/**
 * Atomically reads, applies any migrated legacy seed, and caps+increments a bounded, secret-safe
 * pre-send retry counter stored as a single narrow integer field (`legacy_pre_send_attempts`) on
 * the Kue job's Redis hash (`<kuePrefix>:job:<kueJobId>`) via ONE atomic Redis server-side Lua
 * EVAL operation. NEVER writes `job.data` or calls `job.save()`.
 *
 * Fails closed (throws `LegacyReplayJournalError`) on missing Redis client, invalid key/ID,
 * Lua EVAL/read/write error, or corrupt counter value.
 *
 * @async
 * @param  {Object} options
 * @param  {Object} [options.store]                  Optional Redis client override supporting eval
 * @param  {Object} [options.job]                    Kue job object (used only for `job.client`)
 * @param  {string|number} options.kueJobId          Canonical positive integer Kue job ID
 * @param  {string} [options.deploymentNamespace]    Optional validated deployment namespace
 * @param  {Object} [options.configs]                Optional configs override
 * @param  {Array}  [options.fallbackClients]        Fallback Redis clients (Kue/Connections)
 * @param  {number} [options.legacyInMemoryAttempts] Optional pre-existing legacy sendAttempts seed
 * @param  {number} [options.maxAttempts=3]          Max pre-send retries allowed before failing
 * @return {Promise<Object>}                         Frozen bounded retry decision
 */
async function consumePreSendRetryAttempt ({
  store,
  job = null,
  kueJobId,
  deploymentNamespace = null,
  configs = null,
  fallbackClients = [],
  legacyInMemoryAttempts = 0,
  maxAttempts = MAX_PRE_SEND_ATTEMPTS
} = {}) {
  const safeJobId = normalizeKueJobId(kueJobId);
  if (deploymentNamespace !== null && deploymentNamespace !== undefined) {
    normalizeDeploymentNamespace(deploymentNamespace);
  }
  if (!Number.isSafeInteger(maxAttempts) || maxAttempts < 1) {
    throw new LegacyReplayJournalError('Invalid maxAttempts bound for pre-send retry counter', {
      code: 'PRE_SEND_RETRY_COUNTER_INVALID_CONFIG',
      status: 503,
      outcome: JOURNAL_OUTCOMES.DENIED_UNKNOWN
    });
  }

  let legacySeed = 0;
  if (legacyInMemoryAttempts !== undefined && legacyInMemoryAttempts !== null) {
    if (
      typeof legacyInMemoryAttempts !== 'number' ||
      !Number.isSafeInteger(legacyInMemoryAttempts) ||
      legacyInMemoryAttempts < 0
    ) {
      throw new LegacyReplayJournalError(
        'Job metadata sendAttempts value is corrupt; failing closed',
        {
          code: 'PRE_SEND_RETRY_COUNTER_CORRUPT',
          status: 503,
          outcome: JOURNAL_OUTCOMES.DENIED_UNKNOWN
        }
      );
    }
    legacySeed = legacyInMemoryAttempts;
  }

  const client = resolvePreSendAttemptClient({ store, job, fallbackClients });
  const redisKey = resolvePreSendAttemptKey(client, safeJobId, configs);

  let rawResult;
  try {
    rawResult = await execRedisHashCommand(client, 'eval', [
      PRE_SEND_RETRY_COUNTER_LUA_SCRIPT,
      1,
      redisKey,
      PRE_SEND_ATTEMPTS_HASH_FIELD,
      String(legacySeed),
      String(maxAttempts),
      safeJobId
    ]);
  } catch (err) {
    if (err instanceof LegacyReplayJournalError) {
      throw err;
    }
    throw new LegacyReplayJournalError(
      'Failed to atomically evaluate persisted pre-send retry counter; failing closed',
      {
        code: 'PRE_SEND_RETRY_COUNTER_SCRIPT_FAILED',
        status: 503,
        outcome: JOURNAL_OUTCOMES.DENIED_UNKNOWN,
        causeCode: classifyWriteFailure(err)
      }
    );
  }

  if (!Array.isArray(rawResult) || rawResult.length !== 3) {
    throw new LegacyReplayJournalError(
      'Persisted pre-send retry counter script returned malformed response; failing closed',
      {
        code: 'PRE_SEND_RETRY_COUNTER_CORRUPT',
        status: 503,
        outcome: JOURNAL_OUTCOMES.DENIED_UNKNOWN
      }
    );
  }

  const [status, rawPrevious, rawAttempts] = rawResult;
  if (status === 'ERR_CONFIG') {
    throw new LegacyReplayJournalError(
      'Invalid configuration passed to pre-send retry counter script; failing closed',
      {
        code: 'PRE_SEND_RETRY_COUNTER_INVALID_CONFIG',
        status: 503,
        outcome: JOURNAL_OUTCOMES.DENIED_UNKNOWN
      }
    );
  }
  if (status === 'ERR_MISSING_JOB') {
    throw new LegacyReplayJournalError(
      'Kue job hash is missing; refusing to create a retry counter without the job',
      {
        code: 'PRE_SEND_RETRY_COUNTER_JOB_MISSING',
        status: 503,
        outcome: JOURNAL_OUTCOMES.DENIED_UNKNOWN
      }
    );
  }
  if (status === 'ERR_IDENTITY') {
    throw new LegacyReplayJournalError(
      'Kue job key does not match the requested job ID; failing closed',
      {
        code: 'PRE_SEND_RETRY_COUNTER_JOB_IDENTITY',
        status: 503,
        outcome: JOURNAL_OUTCOMES.DENIED_UNKNOWN
      }
    );
  }
  if (status === 'ERR_CORRUPT' || (status !== 'ALLOWED' && status !== 'DENIED')) {
    throw new LegacyReplayJournalError(
      'Persisted pre-send retry counter is corrupt; failing closed',
      {
        code: 'PRE_SEND_RETRY_COUNTER_CORRUPT',
        status: 503,
        outcome: JOURNAL_OUTCOMES.DENIED_UNKNOWN
      }
    );
  }

  const previousAttempts = parseLuaCounterInt(rawPrevious);
  const attempts = parseLuaCounterInt(rawAttempts);

  if (status === 'ALLOWED') {
    if (
      previousAttempts < legacySeed ||
      attempts !== previousAttempts + 1 ||
      attempts > maxAttempts
    ) {
      throw new LegacyReplayJournalError(
        'Persisted pre-send retry counter returned inconsistent allowed count; failing closed',
        {
          code: 'PRE_SEND_RETRY_COUNTER_CORRUPT',
          status: 503,
          outcome: JOURNAL_OUTCOMES.DENIED_UNKNOWN
        }
      );
    }
    return Object.freeze({
      allowed: true,
      exhausted: false,
      previousAttempts,
      attempts,
      maxAttempts,
      redisKey,
      field: PRE_SEND_ATTEMPTS_HASH_FIELD
    });
  }

  if (
    attempts < maxAttempts ||
    attempts < legacySeed ||
    previousAttempts !== attempts
  ) {
    throw new LegacyReplayJournalError(
      'Persisted pre-send retry counter returned inconsistent denied count; failing closed',
      {
        code: 'PRE_SEND_RETRY_COUNTER_CORRUPT',
        status: 503,
        outcome: JOURNAL_OUTCOMES.DENIED_UNKNOWN
      }
    );
  }

  return Object.freeze({
    allowed: false,
    exhausted: true,
    previousAttempts,
    attempts,
    maxAttempts,
    redisKey,
    field: PRE_SEND_ATTEMPTS_HASH_FIELD
  });
}

module.exports = {
  JOURNAL_WRITE_CONCERN,
  JOURNAL_READ_PREFERENCE,
  JOURNAL_READ_CONCERN,
  JOURNAL_OUTCOMES,
  MAX_PRE_SEND_ATTEMPTS,
  PRE_SEND_ATTEMPTS_HASH_FIELD,
  PRE_SEND_RETRY_COUNTER_LUA_SCRIPT,
  ALLOWED_ACQUIRE_OPTION_KEYS,
  ALLOWED_READ_OPTION_KEYS,
  ALLOWED_MINT_OPTION_KEYS,
  LegacyReplayJournalError,
  configureRuntime,
  resetRuntime,
  isLegacyReplayJournalFlagEnabled,
  resolveDeploymentNamespace,
  resolveOwnerId,
  normalizeDeploymentNamespace,
  normalizeKueJobId,
  normalizeOwnerId,
  assertNoSecretLikeValue,
  isDuplicateKeyError,
  classifyWriteFailure,
  classifyReadFailure,
  getJournalStore,
  verifyLegacyReplayJournalUniqueIndex,
  acquireLegacyReplayPermit,
  mintLegacyReplayPermitForCommittedClaim,
  readLegacyReplayTombstone,
  isAuthenticLocalPermit,
  resolvePreSendAttemptKey,
  consumePreSendRetryAttempt
};
