// flexiWAN SD-WAN software - flexiEdge, flexiManage.
// For more information go to https://flexiwan.com
// Copyright (C) 2026  flexiWAN Ltd.

'use strict';

const {
  LEGACY_REPLAY_RECOVERY_UNIQUE_INDEX_NAME,
  RECOVERY_WRITE_CONCERN,
  isValidSafeIdentifier,
  isValidCanonicalKueJobId,
  getLegacyReplayRecoveryModel
} = require('../models/legacyReplayRecovery');
const {
  LEGACY_REPLAY_JOURNAL_STATE_CLAIMED,
  LEGACY_REPLAY_JOURNAL_SCHEMA_VERSION,
  LEGACY_REPLAY_JOURNAL_UNIQUE_INDEX_NAME,
  isValidSafeIdentifier: isValidJournalIdentifier,
  isValidCanonicalKueJobId: isValidJournalJobId,
  getLegacyReplayJournalModel
} = require('../models/legacyReplayJournal');

// This API intentionally does not mint or expose a Stage 2 send permit. Stage 2 permits are
// local, insert-origin capabilities; recovery's transactional tombstone must not be treated as
// one until Stage 2 explicitly supports the recovery operation. No broker/Kue/socket/sync path
// imports or invokes this module.
const MAX_COMMIT_RETRIES = 5;
const COMMIT_RETRY_DELAY_MS = 20;
const COMMIT_RETRY_BUDGET_MS = 5000;
const IDENTITY_FIELDS = Object.freeze([
  'deploymentNamespace',
  'kueJobId',
  'ownerExecutionToken',
  'organizationId',
  'tunnelId',
  'generation',
  'operationId',
  'action',
  'side',
  'machineId'
]);

class LegacyReplayRecoveryError extends Error {
  constructor (message, { code = 'LEGACY_REPLAY_RECOVERY_ERROR', status = 503 } = {}) {
    super(message);
    this.name = 'LegacyReplayRecoveryError';
    this.code = code;
    this.status = status;
  }
}

function assertPlainObject (value, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new LegacyReplayRecoveryError(`${label} must be a plain object`, {
      code: 'INVALID_RECOVERY_INPUT',
      status: 400
    });
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    throw new LegacyReplayRecoveryError(`${label} must be a plain object`, {
      code: 'INVALID_RECOVERY_INPUT',
      status: 400
    });
  }
}

function normalizeIdentity (identity) {
  assertPlainObject(identity, 'identity');
  const keys = Object.keys(identity).sort();
  if (
    keys.length !== IDENTITY_FIELDS.length ||
    !IDENTITY_FIELDS.every((field) => keys.includes(field))
  ) {
    throw new LegacyReplayRecoveryError(
      'identity must contain exactly the recovery operation binding fields',
      { code: 'INVALID_RECOVERY_IDENTITY', status: 400 }
    );
  }
  if (
    !isValidSafeIdentifier(identity.deploymentNamespace) ||
    !isValidJournalJobId(identity.kueJobId) ||
    !IDENTITY_FIELDS.filter((field) =>
      !['kueJobId', 'generation'].includes(field)
    ).every((field) =>
      isValidSafeIdentifier(identity[field]) && isValidJournalIdentifier(identity[field])
    ) ||
    !Number.isSafeInteger(identity.generation) ||
    identity.generation < 0
  ) {
    throw new LegacyReplayRecoveryError(
      'identity contains invalid or secret-like operation binding metadata',
      { code: 'INVALID_RECOVERY_IDENTITY', status: 400 }
    );
  }
  if (!isValidCanonicalKueJobId(identity.kueJobId)) {
    throw new LegacyReplayRecoveryError('kueJobId is not canonical', {
      code: 'INVALID_RECOVERY_IDENTITY',
      status: 400
    });
  }
  return Object.freeze(
    Object.fromEntries(IDENTITY_FIELDS.map((field) => [field, identity[field]]))
  );
}

function identityQuery (identity) {
  return Object.fromEntries(IDENTITY_FIELDS.map((field) => [field, identity[field]]));
}

function buildLegacyReplayRecoveryIdentity ({
  job,
  deploymentNamespace,
  ownerExecutionToken
} = {}) {
  const response = job && job.data && job.data.response;
  const payload = response && response.data && typeof response.data === 'object'
    ? response.data
    : response;
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new LegacyReplayRecoveryError(
      'Legacy job response does not contain a recovery operation binding',
      { code: 'INVALID_RECOVERY_IDENTITY', status: 400 }
    );
  }
  return normalizeIdentity({
    deploymentNamespace,
    kueJobId: job && job.id != null ? String(job.id) : null,
    ownerExecutionToken,
    organizationId: payload.org,
    tunnelId: payload.tunnelId,
    generation: payload.tunnelGeneration,
    operationId: payload.operationId,
    action: payload.action,
    side: payload.side,
    machineId: payload.machineId
  });
}

function getDefaultStores () {
  const recoveryStore = getLegacyReplayRecoveryModel();
  return { recoveryStore, journalStore: getLegacyReplayJournalModel() };
}

function resolveStores ({ recoveryStore, journalStore, connection } = {}) {
  if (!recoveryStore || !journalStore) {
    const defaults = getDefaultStores();
    recoveryStore = recoveryStore || defaults.recoveryStore;
    journalStore = journalStore || defaults.journalStore;
  }
  const resolvedConnection = connection || (recoveryStore && recoveryStore.db);
  if (
    !resolvedConnection ||
    typeof resolvedConnection.startSession !== 'function' ||
    recoveryStore.db !== resolvedConnection ||
    journalStore.db !== resolvedConnection
  ) {
    throw new LegacyReplayRecoveryError(
      'Recovery and journal models must share the same mainDB transaction connection',
      { code: 'RECOVERY_CONNECTION_MISMATCH', status: 503 }
    );
  }
  return { recoveryStore, journalStore, connection: resolvedConnection };
}

function indexKeyMatches (index, fields) {
  if (!index || !index.key || typeof index.key !== 'object' || Array.isArray(index.key)) {
    return false;
  }
  const keys = Object.keys(index.key);
  return keys.length === fields.length &&
    fields.every((field, i) => keys[i] === field && index.key[field] === 1);
}

async function assertUniqueIndex (store, expectedName, fields, label) {
  let indexes;
  try {
    if (!store.collection || typeof store.collection.indexes !== 'function') {
      throw new Error('index inspection unavailable');
    }
    indexes = await store.collection.indexes();
  } catch (err) {
    throw new LegacyReplayRecoveryError(`${label} index verification failed`, {
      code: 'RECOVERY_INDEX_UNVERIFIED',
      status: 503
    });
  }
  if (!Array.isArray(indexes)) {
    throw new LegacyReplayRecoveryError(`${label} index verification returned invalid data`, {
      code: 'RECOVERY_INDEX_UNVERIFIED',
      status: 503
    });
  }
  if (indexes.some((index) =>
    index && index.expireAfterSeconds !== undefined && index.expireAfterSeconds !== null
  )) {
    throw new LegacyReplayRecoveryError(`${label} has a forbidden TTL index`, {
      code: 'RECOVERY_TTL_INDEX_FORBIDDEN',
      status: 503
    });
  }
  const valid = indexes.some((index) =>
    index &&
    index.name === expectedName &&
    index.unique === true &&
    index.sparse !== true &&
    index.partialFilterExpression === undefined &&
    indexKeyMatches(index, fields)
  );
  if (!valid) {
    throw new LegacyReplayRecoveryError(`${label} required unique index is missing or invalid`, {
      code: 'RECOVERY_UNIQUE_INDEX_MISSING',
      status: 503
    });
  }
}

function isDuplicateKeyError (err) {
  return Boolean(err && (
    err.code === 11000 ||
    (err.cause && err.cause.code === 11000) ||
    (Array.isArray(err.writeErrors) && err.writeErrors.some((write) => write.code === 11000))
  ));
}

function isUnknownTransactionCommitResult (err) {
  return Boolean(err && (
    (typeof err.hasErrorLabel === 'function' &&
      err.hasErrorLabel('UnknownTransactionCommitResult')) ||
    (Array.isArray(err.errorLabels) &&
      err.errorLabels.includes('UnknownTransactionCommitResult'))
  ));
}

function isUncertainWriteError (err) {
  return Boolean(err && (
    isUnknownTransactionCommitResult(err) ||
    err.name === 'MongoNetworkError' ||
    err.name === 'MongoNetworkTimeoutError' ||
    err.name === 'MongoServerSelectionError' ||
    err.name === 'MongoWriteConcernError' ||
    err.code === 64 ||
    err.code === 89 ||
    err.code === 91
  ));
}

async function ensureLegacyReplayRecoveryIndex ({ recoveryStore = null } = {}) {
  const store = recoveryStore || getLegacyReplayRecoveryModel();
  if (!store || !store.collection || typeof store.collection.createIndex !== 'function') {
    throw new LegacyReplayRecoveryError('Recovery store is unavailable', {
      code: 'RECOVERY_STORE_UNAVAILABLE'
    });
  }
  try {
    await store.collection.createIndex(
      { deploymentNamespace: 1, kueJobId: 1 },
      {
        name: LEGACY_REPLAY_RECOVERY_UNIQUE_INDEX_NAME,
        unique: true,
        sparse: false,
        writeConcern: {
          w: RECOVERY_WRITE_CONCERN.w,
          j: RECOVERY_WRITE_CONCERN.j
        }
      }
    );
  } catch (err) {
    throw new LegacyReplayRecoveryError('LegacyReplayRecovery index creation failed', {
      code: 'RECOVERY_INDEX_CREATE_FAILED',
      status: 503
    });
  }
  await assertUniqueIndex(
    store,
    LEGACY_REPLAY_RECOVERY_UNIQUE_INDEX_NAME,
    ['deploymentNamespace', 'kueJobId'],
    'LegacyReplayRecovery'
  );
  return Object.freeze({
    indexName: LEGACY_REPLAY_RECOVERY_UNIQUE_INDEX_NAME,
    verified: true
  });
}

async function reserveLegacyReplayRecovery ({
  recoveryStore = null,
  identity,
  now = new Date()
} = {}) {
  const normalized = normalizeIdentity(identity);
  if (!(now instanceof Date) || Number.isNaN(now.getTime())) {
    throw new LegacyReplayRecoveryError('now must be a valid Date', {
      code: 'INVALID_RECOVERY_TIMESTAMP',
      status: 400
    });
  }
  const store = recoveryStore || getLegacyReplayRecoveryModel();
  if (!store || !store.db || typeof store.create !== 'function') {
    throw new LegacyReplayRecoveryError('Recovery store is unavailable', {
      code: 'RECOVERY_STORE_UNAVAILABLE'
    });
  }
  await assertUniqueIndex(
    store,
    LEGACY_REPLAY_RECOVERY_UNIQUE_INDEX_NAME,
    ['deploymentNamespace', 'kueJobId'],
    'LegacyReplayRecovery'
  );
  try {
    await store.create([{
      ...normalized,
      status: 'reserved',
      disposition: 'unresolved',
      cleanupProgress: 'not_started',
      version: 0,
      createdAt: new Date(now.getTime()),
      updatedAt: new Date(now.getTime())
    }], {
      writeConcern: {
        w: RECOVERY_WRITE_CONCERN.w,
        j: RECOVERY_WRITE_CONCERN.j
      }
    });
    return Object.freeze({ status: 'reserved', version: 0, reserved: true });
  } catch (err) {
    if (isDuplicateKeyError(err)) {
      return Object.freeze({ status: 'duplicate', version: null, reserved: false });
    }
    if (isUncertainWriteError(err)) {
      return Object.freeze({
        status: 'unknown',
        version: null,
        reserved: null,
        errorCode: 'RESERVATION_WRITE_UNKNOWN'
      });
    }
    throw err;
  }
}

async function commitWithRetry (session) {
  const deadline = Date.now() + COMMIT_RETRY_BUDGET_MS;
  let lastError = null;
  for (let attempt = 1; attempt <= MAX_COMMIT_RETRIES; attempt += 1) {
    try {
      await session.commitTransaction();
      return { committed: true, error: null };
    } catch (err) {
      lastError = err;
      if (!isUnknownTransactionCommitResult(err)) break;
      const remaining = deadline - Date.now();
      if (attempt === MAX_COMMIT_RETRIES || remaining <= 0) break;
      await new Promise((resolve) =>
        setTimeout(resolve, Math.min(COMMIT_RETRY_DELAY_MS * attempt, remaining))
      );
    }
  }
  return { committed: false, error: lastError };
}

async function armLegacyReplayRecovery ({
  recoveryStore = null,
  journalStore = null,
  connection = null,
  identity,
  expectedVersion
} = {}) {
  const normalized = normalizeIdentity(identity);
  if (
    !Number.isSafeInteger(expectedVersion) ||
    expectedVersion < 0 ||
    expectedVersion === Number.MAX_SAFE_INTEGER
  ) {
    throw new LegacyReplayRecoveryError(
      'expectedVersion must be a non-negative safe integer below Number.MAX_SAFE_INTEGER',
      { code: 'INVALID_RECOVERY_VERSION', status: 400 }
    );
  }
  const stores = resolveStores({ recoveryStore, journalStore, connection });
  await Promise.all([
    assertUniqueIndex(
      stores.recoveryStore,
      LEGACY_REPLAY_RECOVERY_UNIQUE_INDEX_NAME,
      ['deploymentNamespace', 'kueJobId'],
      'LegacyReplayRecovery'
    ),
    assertUniqueIndex(
      stores.journalStore,
      LEGACY_REPLAY_JOURNAL_UNIQUE_INDEX_NAME,
      ['deploymentNamespace', 'kueJobId'],
      'LegacyReplayJournal'
    )
  ]);
  if (
    !stores.journalStore.collection ||
    typeof stores.journalStore.collection.insertOne !== 'function' ||
    typeof stores.recoveryStore.findOne !== 'function' ||
    typeof stores.recoveryStore.findOneAndUpdate !== 'function'
  ) {
    throw new LegacyReplayRecoveryError('Recovery transaction stores are incomplete', {
      code: 'RECOVERY_STORE_UNAVAILABLE'
    });
  }

  const session = await stores.connection.startSession();
  let commitAttempted = false;
  let transactionError = null;
  let committedRecovery = null;
  let commitOutcome = null;
  try {
    session.startTransaction({
      readPreference: 'primary',
      readConcern: { level: 'snapshot' },
      writeConcern: { w: 'majority', j: true }
    });
    const reservation = await stores.recoveryStore
      .findOne({
        ...identityQuery(normalized),
        status: 'reserved',
        version: expectedVersion
      })
      .session(session)
      .lean()
      .exec();
    if (!reservation) {
      transactionError = new LegacyReplayRecoveryError(
        'No exact open recovery reservation matches the supplied operation binding and token',
        { code: 'RECOVERY_RESERVATION_MISMATCH', status: 409 }
      );
    } else {
      const journalDoc = Reflect.construct(stores.journalStore, [{
        deploymentNamespace: normalized.deploymentNamespace,
        kueJobId: normalized.kueJobId,
        ownerId: normalized.ownerExecutionToken,
        status: LEGACY_REPLAY_JOURNAL_STATE_CLAIMED,
        schemaVersion: LEGACY_REPLAY_JOURNAL_SCHEMA_VERSION,
        createdAt: new Date()
      }]);
      await journalDoc.validate();
      const rawJournalDoc = journalDoc.toObject({ depopulate: true, versionKey: false });
      await stores.journalStore.collection.insertOne(rawJournalDoc, { session });

      committedRecovery = await stores.recoveryStore.findOneAndUpdate(
        {
          ...identityQuery(normalized),
          status: 'reserved',
          version: expectedVersion
        },
        { $set: { status: 'armed' }, $inc: { version: 1 } },
        { new: true, runValidators: true, session }
      );
      if (!committedRecovery) {
        transactionError = new LegacyReplayRecoveryError(
          'Recovery reservation changed before it could be armed',
          { code: 'RECOVERY_RESERVATION_CAS_FAILED', status: 409 }
        );
      } else {
        commitAttempted = true;
        commitOutcome = await commitWithRetry(session);
      }
    }
  } catch (err) {
    transactionError = err;
  } finally {
    if (!commitAttempted && session.inTransaction && session.inTransaction()) {
      try {
        await session.abortTransaction();
      } catch {
        // The operation still fails closed if the server already aborted the transaction.
      }
    }
    try {
      await session.endSession();
    } catch {
      // Session cleanup cannot change whether a transaction commit was acknowledged.
    }
  }

  if (commitAttempted && commitOutcome && !commitOutcome.committed) {
    if (isDuplicateKeyError(commitOutcome.error)) {
      return Object.freeze({
        status: 'duplicate',
        armed: false,
        sendAllowed: false,
        reason: 'duplicate_tombstone'
      });
    }
    return Object.freeze({
      status: 'unknown',
      armed: null,
      sendAllowed: false,
      reason: 'transaction_commit_unknown',
      errorCode: commitOutcome.error && commitOutcome.error.code
        ? String(commitOutcome.error.code)
        : 'UNKNOWN_TRANSACTION_COMMIT_RESULT'
    });
  }
  if (transactionError) {
    if (isDuplicateKeyError(transactionError)) {
      return Object.freeze({
        status: 'duplicate',
        armed: false,
        sendAllowed: false,
        reason: 'duplicate_tombstone'
      });
    }
    if (transactionError instanceof LegacyReplayRecoveryError) {
      return Object.freeze({
        status: 'denied',
        armed: false,
        sendAllowed: false,
        reason: transactionError.code,
        statusCode: transactionError.status
      });
    }
    throw transactionError;
  }
  return Object.freeze({
    status: 'armed',
    armed: true,
    version: expectedVersion + 1,
    sendAllowed: false,
    integrationGate: 'STAGE2_RECOVERY_PERMIT_INTEGRATION_REQUIRED'
  });
}

async function readLegacyReplayRecovery ({ recoveryStore = null, identity } = {}) {
  const normalized = normalizeIdentity(identity);
  const store = recoveryStore || getLegacyReplayRecoveryModel();
  if (!store || typeof store.findOne !== 'function') {
    throw new LegacyReplayRecoveryError('Recovery store is unavailable', {
      code: 'RECOVERY_STORE_UNAVAILABLE'
    });
  }
  const document = await store.findOne(identityQuery(normalized))
    .select('status version disposition cleanupProgress schemaVersion updatedAt')
    .lean();
  if (!document) {
    return Object.freeze({
      found: false,
      status: null,
      version: null,
      disposition: null,
      cleanupProgress: null,
      sendAllowed: false,
      integrationGate: 'STAGE2_RECOVERY_PERMIT_INTEGRATION_REQUIRED'
    });
  }
  return Object.freeze({
    found: true,
    status: document.status,
    version: document.version,
    disposition: document.disposition,
    cleanupProgress: document.cleanupProgress,
    sendAllowed: false,
    integrationGate: 'STAGE2_RECOVERY_PERMIT_INTEGRATION_REQUIRED'
  });
}

async function retireLegacyReplayRecovery ({
  recoveryStore = null,
  identity,
  expectedVersion
} = {}) {
  const normalized = normalizeIdentity(identity);
  if (
    !Number.isSafeInteger(expectedVersion) ||
    expectedVersion < 0 ||
    expectedVersion === Number.MAX_SAFE_INTEGER
  ) {
    throw new LegacyReplayRecoveryError(
      'expectedVersion must be a non-negative safe integer below Number.MAX_SAFE_INTEGER',
      { code: 'INVALID_RECOVERY_VERSION', status: 400 }
    );
  }
  const store = recoveryStore || getLegacyReplayRecoveryModel();
  if (!store || typeof store.findOneAndUpdate !== 'function') {
    throw new LegacyReplayRecoveryError('Recovery store is unavailable', {
      code: 'RECOVERY_STORE_UNAVAILABLE'
    });
  }
  await assertUniqueIndex(
    store,
    LEGACY_REPLAY_RECOVERY_UNIQUE_INDEX_NAME,
    ['deploymentNamespace', 'kueJobId'],
    'LegacyReplayRecovery'
  );
  let retired;
  try {
    retired = await store.findOneAndUpdate(
      {
        ...identityQuery(normalized),
        status: 'reserved',
        version: expectedVersion
      },
      { $set: { status: 'retired' }, $inc: { version: 1 } },
      {
        new: true,
        runValidators: true,
        writeConcern: {
          w: RECOVERY_WRITE_CONCERN.w,
          j: RECOVERY_WRITE_CONCERN.j
        }
      }
    );
  } catch (err) {
    if (isUncertainWriteError(err)) {
      return Object.freeze({
        status: 'unknown',
        retired: null,
        reason: 'retirement_write_unknown'
      });
    }
    throw err;
  }
  if (!retired) {
    return Object.freeze({
      status: 'denied',
      retired: false,
      reason: 'reservation_cas_failed'
    });
  }
  return Object.freeze({ status: 'retired', retired: true, version: expectedVersion + 1 });
}

async function holdLegacyReplayRecovery ({
  recoveryStore = null,
  identity,
  expectedVersion
} = {}) {
  const normalized = normalizeIdentity(identity);
  if (
    !Number.isSafeInteger(expectedVersion) ||
    expectedVersion < 0 ||
    expectedVersion === Number.MAX_SAFE_INTEGER
  ) {
    throw new LegacyReplayRecoveryError(
      'expectedVersion must be a non-negative safe integer below Number.MAX_SAFE_INTEGER',
      { code: 'INVALID_RECOVERY_VERSION', status: 400 }
    );
  }
  const store = recoveryStore || getLegacyReplayRecoveryModel();
  if (!store || typeof store.findOneAndUpdate !== 'function') {
    throw new LegacyReplayRecoveryError('Recovery store is unavailable', {
      code: 'RECOVERY_STORE_UNAVAILABLE'
    });
  }
  await assertUniqueIndex(
    store,
    LEGACY_REPLAY_RECOVERY_UNIQUE_INDEX_NAME,
    ['deploymentNamespace', 'kueJobId'],
    'LegacyReplayRecovery'
  );
  let held;
  try {
    held = await store.findOneAndUpdate(
      {
        ...identityQuery(normalized),
        status: 'armed',
        permitMintedAt: null,
        version: expectedVersion
      },
      {
        $set: { status: 'held', disposition: 'manual_review' },
        $inc: { version: 1 }
      },
      {
        new: true,
        runValidators: true,
        writeConcern: {
          w: RECOVERY_WRITE_CONCERN.w,
          j: RECOVERY_WRITE_CONCERN.j
        }
      }
    );
  } catch (err) {
    if (isUncertainWriteError(err)) {
      return Object.freeze({
        status: 'unknown',
        held: null,
        reason: 'hold_write_unknown'
      });
    }
    throw err;
  }
  if (!held) {
    return Object.freeze({
      status: 'denied',
      held: false,
      reason: 'armed_hold_cas_failed'
    });
  }
  return Object.freeze({
    status: 'held',
    held: true,
    version: expectedVersion + 1,
    sendAllowed: false,
    integrationGate: 'STAGE2_RECOVERY_PERMIT_INTEGRATION_REQUIRED'
  });
}

module.exports = {
  IDENTITY_FIELDS,
  LegacyReplayRecoveryError,
  buildLegacyReplayRecoveryIdentity,
  ensureLegacyReplayRecoveryIndex,
  readLegacyReplayRecovery,
  reserveLegacyReplayRecovery,
  armLegacyReplayRecovery,
  retireLegacyReplayRecovery,
  holdLegacyReplayRecovery,
  isUnknownTransactionCommitResult
};
