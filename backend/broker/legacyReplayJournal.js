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

function hasRedisHashCounterApi (candidate) {
  return Boolean(
    candidate &&
    typeof candidate === 'object' &&
    typeof candidate.hget === 'function' &&
    typeof candidate.hincrby === 'function'
  );
}

function resolvePreSendAttemptClient ({ store, job, fallbackClients } = {}) {
  if (store !== undefined && store !== null) {
    if (!hasRedisHashCounterApi(store)) {
      throw new LegacyReplayJournalError(
        'Configured pre-send retry counter store does not support atomic Redis hash commands',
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
    if (!hasRedisHashCounterApi(runtime.preSendAttemptStore)) {
      throw new LegacyReplayJournalError(
        'Configured runtime pre-send retry counter store does not support atomic Redis hash ' +
        'commands',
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
    if (hasRedisHashCounterApi(candidates[i])) {
      return candidates[i];
    }
  }
  throw new LegacyReplayJournalError(
    'No Redis client with atomic hash commands available for pre-send retry counter; ' +
    'failing closed',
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

function parseStoredPreSendAttempts (rawValue) {
  if (rawValue === null || rawValue === undefined) {
    return 0;
  }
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
 * Atomically reads and increments a bounded, secret-safe pre-send retry counter stored as a
 * single narrow integer field (`legacy_pre_send_attempts`) on the Kue job's Redis hash
 * (`<kuePrefix>:job:<kueJobId>`). NEVER writes `job.data` or calls `job.save()`.
 *
 * Fails closed (throws `LegacyReplayJournalError`) on missing Redis client, invalid key/ID,
 * read/write error, or corrupt counter value.
 *
 * @async
 * @param  {Object} options
 * @param  {Object} [options.store]                  Optional Redis hash client override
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

  let rawCurrent;
  try {
    rawCurrent = await execRedisHashCommand(client, 'hget', [
      redisKey,
      PRE_SEND_ATTEMPTS_HASH_FIELD
    ]);
  } catch (err) {
    if (err instanceof LegacyReplayJournalError) {
      throw err;
    }
    throw new LegacyReplayJournalError(
      'Failed to read persisted pre-send retry counter; failing closed',
      {
        code: 'PRE_SEND_RETRY_COUNTER_READ_FAILED',
        status: 503,
        outcome: JOURNAL_OUTCOMES.DENIED_UNKNOWN,
        causeCode: classifyReadFailure(err)
      }
    );
  }

  const persistedBefore = parseStoredPreSendAttempts(rawCurrent);
  const effectiveBefore = Math.max(persistedBefore, legacySeed);
  if (effectiveBefore >= maxAttempts) {
    return Object.freeze({
      allowed: false,
      exhausted: true,
      previousAttempts: effectiveBefore,
      attempts: effectiveBefore,
      maxAttempts,
      redisKey,
      field: PRE_SEND_ATTEMPTS_HASH_FIELD
    });
  }

  const delta = (effectiveBefore - persistedBefore) + 1;
  let rawNext;
  try {
    rawNext = await execRedisHashCommand(client, 'hincrby', [
      redisKey,
      PRE_SEND_ATTEMPTS_HASH_FIELD,
      delta
    ]);
  } catch (err) {
    if (err instanceof LegacyReplayJournalError) {
      throw err;
    }
    throw new LegacyReplayJournalError(
      'Failed to atomically increment persisted pre-send retry counter; failing closed',
      {
        code: 'PRE_SEND_RETRY_COUNTER_WRITE_FAILED',
        status: 503,
        outcome: JOURNAL_OUTCOMES.DENIED_UNKNOWN,
        causeCode: classifyWriteFailure(err)
      }
    );
  }

  const nextAttempts = parseStoredPreSendAttempts(rawNext);
  if (nextAttempts < effectiveBefore + 1) {
    throw new LegacyReplayJournalError(
      'Persisted pre-send retry counter returned unexpected non-monotonic value; failing closed',
      {
        code: 'PRE_SEND_RETRY_COUNTER_CORRUPT',
        status: 503,
        outcome: JOURNAL_OUTCOMES.DENIED_UNKNOWN
      }
    );
  }

  const allowed = nextAttempts <= maxAttempts;
  return Object.freeze({
    allowed,
    exhausted: !allowed,
    previousAttempts: nextAttempts - delta,
    attempts: nextAttempts,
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
  ALLOWED_ACQUIRE_OPTION_KEYS,
  ALLOWED_READ_OPTION_KEYS,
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
  readLegacyReplayTombstone,
  isAuthenticLocalPermit,
  resolvePreSendAttemptKey,
  consumePreSendRetryAttempt
};
