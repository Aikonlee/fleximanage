// flexiWAN SD-WAN software - flexiEdge, flexiManage.
// For more information go to https://flexiwan.com
// Copyright (C) 2026  flexiWAN Ltd.

'use strict';

const crypto = require('crypto');
const {
  LEGACY_REPLAY_JOURNAL_STATE_CLAIMED,
  LEGACY_REPLAY_JOURNAL_SCHEMA_VERSION,
  JOURNAL_WRITE_CONCERN,
  JOURNAL_READ_PREFERENCE,
  JOURNAL_READ_CONCERN,
  ALLOWED_JOURNAL_DOCUMENT_FIELDS,
  hasSecretLikePattern,
  isValidSafeIdentifier,
  isValidCanonicalKueJobId,
  getLegacyReplayJournalModel
} = require('../models/legacyReplayJournal');

// Stage 1 standalone legacy replay journal store & permit API.
//
// IMPORTANT SCOPE NOTE:
// - This module is NOT wired into broker.js send paths in Stage 1 and does NOT claim
//   legacy replay is fixed until later broker wiring & acceptance stages complete.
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
  return getLegacyReplayJournalModel();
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

module.exports = {
  JOURNAL_WRITE_CONCERN,
  JOURNAL_READ_PREFERENCE,
  JOURNAL_READ_CONCERN,
  JOURNAL_OUTCOMES,
  ALLOWED_ACQUIRE_OPTION_KEYS,
  ALLOWED_READ_OPTION_KEYS,
  LegacyReplayJournalError,
  normalizeDeploymentNamespace,
  normalizeKueJobId,
  normalizeOwnerId,
  assertNoSecretLikeValue,
  isDuplicateKeyError,
  classifyWriteFailure,
  classifyReadFailure,
  getJournalStore,
  acquireLegacyReplayPermit,
  readLegacyReplayTombstone,
  isAuthenticLocalPermit
};
