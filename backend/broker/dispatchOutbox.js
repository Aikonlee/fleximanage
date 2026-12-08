// flexiWAN SD-WAN software - flexiEdge, flexiManage.
// For more information go to https://flexiwan.com
// Copyright (C) 2026  flexiWAN Ltd.

'use strict';

const { SENSITIVE_KEY } = require('../utils/redact');

const FENCE_ENVELOPE_VERSION = 1;
const CLAIMABLE_STATUSES = ['pending_enqueue', 'queued'];
const ALLOWED_SIDES = new Set(['single', 'deviceA', 'deviceB']);
const ALLOWED_KUE_RESPONSE_METHODS = new Set(['fencedOutbox']);
const ALLOWED_FENCE_KEYS = new Set([
  'version',
  'opId',
  'revision',
  'entityType',
  'entityId',
  'machineId',
  'side',
  'action'
]);
const ALLOWED_KUE_MESSAGE_KEYS = new Set(['fence']);
const ALLOWED_KUE_RESPONSE_KEYS = new Set(['method', 'data']);
const ALLOWED_KUE_METADATA_KEYS = new Set([
  'target',
  'username',
  'org',
  'init',
  'jobUpdated',
  'sendAttempts'
]);
const ALLOWED_KUE_JOB_DATA_KEYS = new Set([
  'message',
  'response',
  'metadata',
  'ignoreFailure'
]);
const OUTBOX_INTENT_FIELD_SPECS = Object.freeze({
  targetUsePrivateEndpoints: { type: 'boolean' },
  previousUsePrivateEndpoints: { type: 'boolean' },
  lifecycleGeneration: { type: 'nonNegativeInt' },
  tunnelNum: { type: 'positiveInt' },
  encryptionMethod: { type: 'enum', values: new Set(['psk', 'ikev2', 'none']) },
  trigger: {
    type: 'enum',
    values: new Set(['api', 'reprovision', 'rollback', 'sync', 'reconcile', 'recovery'])
  }
});

const FORBIDDEN_KUE_KEYS = new Set([
  'tasks',
  'ipsec',
  'localsa',
  'remotesa',
  'tunnelkeys',
  'cryptokey',
  'integrkey',
  'presharedkey',
  'key1',
  'key2',
  'key3',
  'key4'
]);

const SAFE_ID_PATTERN = /^[a-zA-Z0-9_.:-]{1,128}$/;
const SAFE_SHORT_ID_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/;
const SAFE_TYPE_PATTERN = /^[a-z][a-zA-Z0-9_-]{0,31}$/;
const SAFE_ACTION_PATTERN = /^[a-z][a-z0-9_.:-]{0,31}$/;
const HEX_SECRET_PATTERN = /[0-9a-f]{32,}/i;
const PEM_SECRET_PATTERN = /-----BEGIN [A-Z0-9 ]+-----/i;
const JWT_SECRET_PATTERN = /^eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;

class EnqueueFailedError extends Error {
  constructor (message, { opId, revision, machineId, cause } = {}) {
    super(message);
    this.name = 'EnqueueFailedError';
    this.intentPersisted = true;
    this.opId = opId;
    this.revision = revision;
    this.machineId = machineId;
    this.cause = cause || null;
  }
}

function normalizeKey (key) {
  return String(key).toLowerCase().replace(/[^a-z0-9]/g, '');
}

function isPlainObject (value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isSecretLikeScalar (value) {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed) return false;
  return (
    HEX_SECRET_PATTERN.test(trimmed) ||
    PEM_SECRET_PATTERN.test(trimmed) ||
    JWT_SECRET_PATTERN.test(trimmed)
  );
}

function assertSafeScalarString (value, fieldName, { pattern = null, maxLength = 128 } = {}) {
  if (typeof value !== 'string') {
    throw new Error(`${fieldName} must be a non-empty string`);
  }
  const trimmed = value.trim();
  if (!trimmed) {
    throw new Error(`${fieldName} must be a non-empty string`);
  }
  if (trimmed.length > maxLength) {
    throw new Error(`${fieldName} exceeds maximum length ${maxLength}`);
  }
  if (isSecretLikeScalar(trimmed)) {
    throw new Error(`${fieldName} contains a secret-like value and is forbidden`);
  }
  if (pattern && !pattern.test(trimmed)) {
    throw new Error(`${fieldName} contains disallowed characters`);
  }
  return trimmed;
}

function assertKeyNotForbidden (key, childPath, forbidTaskKeys) {
  const norm = normalizeKey(key);
  if (SENSITIVE_KEY.test(key)) {
    throw new Error(`Sensitive secret key "${key}" is forbidden at ${childPath}`);
  }
  if (forbidTaskKeys && FORBIDDEN_KUE_KEYS.has(norm)) {
    throw new Error(`Forbidden non-metadata key "${key}" in Kue payload at ${childPath}`);
  }
}

function assertAllowedKeysOnly (obj, allowedSet, { path = '$', forbidTaskKeys = true } = {}) {
  for (const key of Object.keys(obj)) {
    const childPath = `${path}.${key}`;
    if (!allowedSet.has(key)) {
      assertKeyNotForbidden(key, childPath, forbidTaskKeys);
      throw new Error(`Non-allowlisted metadata key "${key}" is forbidden at ${childPath}`);
    }
  }
}

function assertNoSecrets (
  value,
  { forbidTaskKeys = false, path = '$', seen = new WeakSet() } = {}
) {
  if (typeof value === 'string') {
    if (isSecretLikeScalar(value)) {
      throw new Error(`Secret-like scalar value is forbidden at ${path}`);
    }
    return;
  }
  if (value === null || value === undefined || typeof value !== 'object') {
    return;
  }
  if (value instanceof Date || Buffer.isBuffer(value)) {
    return;
  }
  if (seen.has(value)) {
    throw new Error(`Circular reference not allowed in outbox payload at ${path}`);
  }
  seen.add(value);

  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      assertNoSecrets(value[i], { forbidTaskKeys, path: `${path}[${i}]`, seen });
    }
    return;
  }

  for (const [key, child] of Object.entries(value)) {
    const childPath = `${path}.${key}`;
    assertKeyNotForbidden(key, childPath, forbidTaskKeys);
    assertNoSecrets(child, { forbidTaskKeys, path: childPath, seen });
  }
}

function validateFenceFields (raw, { requireVersion = false, path = '$.fence' } = {}) {
  if (!isPlainObject(raw)) {
    throw new Error(`Fence envelope at ${path} must be a plain object`);
  }
  assertAllowedKeysOnly(raw, ALLOWED_FENCE_KEYS, { path, forbidTaskKeys: true });

  if (requireVersion || raw.version !== undefined) {
    if (raw.version !== FENCE_ENVELOPE_VERSION) {
      throw new Error(`Unsupported fence envelope version: ${raw.version}`);
    }
  }

  const opId = assertSafeScalarString(raw.opId, 'Fence opId', {
    pattern: SAFE_ID_PATTERN,
    maxLength: 128
  });
  if (!Number.isInteger(raw.revision) || raw.revision < 1) {
    throw new Error('Fence revision must be a positive integer');
  }
  const entityType = assertSafeScalarString(raw.entityType, 'Fence entityType', {
    pattern: SAFE_TYPE_PATTERN,
    maxLength: 32
  });
  if (raw.entityId === null || raw.entityId === undefined || typeof raw.entityId === 'object') {
    throw new Error('Fence entityId must be a non-empty scalar identifier');
  }
  const entityId = assertSafeScalarString(String(raw.entityId), 'Fence entityId', {
    pattern: SAFE_SHORT_ID_PATTERN,
    maxLength: 64
  });
  const machineId = assertSafeScalarString(raw.machineId, 'Fence machineId', {
    pattern: SAFE_SHORT_ID_PATTERN,
    maxLength: 64
  });
  const side = raw.side === undefined ? 'single' : raw.side;
  if (typeof side !== 'string' || !ALLOWED_SIDES.has(side)) {
    throw new Error(`Invalid fence side "${side}"`);
  }
  const action = assertSafeScalarString(raw.action, 'Fence action', {
    pattern: SAFE_ACTION_PATTERN,
    maxLength: 32
  });

  return {
    version: FENCE_ENVELOPE_VERSION,
    opId,
    revision: raw.revision,
    entityType,
    entityId,
    machineId,
    side,
    action
  };
}

function validateOutboxIntent (intent, { path = '$.intent' } = {}) {
  if (!isPlainObject(intent)) {
    throw new Error(`Outbox intent at ${path} must be a plain object`);
  }
  const allowedIntentKeys = new Set(Object.keys(OUTBOX_INTENT_FIELD_SPECS));
  assertAllowedKeysOnly(intent, allowedIntentKeys, { path, forbidTaskKeys: true });

  const sanitized = {};
  for (const [key, val] of Object.entries(intent)) {
    const childPath = `${path}.${key}`;
    if (val !== null && typeof val === 'object') {
      throw new Error(`Nested object or array is forbidden in outbox intent at ${childPath}`);
    }
    const spec = OUTBOX_INTENT_FIELD_SPECS[key];
    if (spec.type === 'boolean') {
      if (typeof val !== 'boolean') {
        throw new Error(`Outbox intent field "${key}" must be a boolean`);
      }
      sanitized[key] = val;
    } else if (spec.type === 'nonNegativeInt') {
      if (!Number.isInteger(val) || val < 0) {
        throw new Error(`Outbox intent field "${key}" must be a non-negative integer`);
      }
      sanitized[key] = val;
    } else if (spec.type === 'positiveInt') {
      if (!Number.isInteger(val) || val < 1) {
        throw new Error(`Outbox intent field "${key}" must be a positive integer`);
      }
      sanitized[key] = val;
    } else if (spec.type === 'enum') {
      if (typeof val !== 'string' || !spec.values.has(val)) {
        throw new Error(`Outbox intent field "${key}" has disallowed value`);
      }
      sanitized[key] = val;
    }
  }
  return sanitized;
}

function validateKueMessagePayload (message, { path = '$.message' } = {}) {
  if (!isPlainObject(message)) {
    throw new Error(`Kue message at ${path} must be a plain object`);
  }
  assertAllowedKeysOnly(message, ALLOWED_KUE_MESSAGE_KEYS, { path, forbidTaskKeys: true });
  if (!('fence' in message)) {
    throw new Error(`Kue message at ${path} must contain only a fence object`);
  }
  const fence = validateFenceFields(message.fence, {
    requireVersion: true,
    path: `${path}.fence`
  });
  return { fence };
}

function validateKueResponse (response, { path = '$.response' } = {}) {
  if (!isPlainObject(response)) {
    throw new Error(`Kue response at ${path} must be a plain object`);
  }
  assertAllowedKeysOnly(response, ALLOWED_KUE_RESPONSE_KEYS, { path, forbidTaskKeys: true });
  if (typeof response.method !== 'string' || !ALLOWED_KUE_RESPONSE_METHODS.has(response.method)) {
    throw new Error(
      `Kue response method "${response.method}" is not allowlisted at ${path}.method`
    );
  }
  if (response.data !== undefined) {
    if (!isPlainObject(response.data)) {
      throw new Error(`Kue response data at ${path}.data must be an empty plain object`);
    }
    const dataKeys = Object.keys(response.data);
    if (dataKeys.length > 0) {
      const firstKey = dataKeys[0];
      assertKeyNotForbidden(firstKey, `${path}.data.${firstKey}`, true);
      throw new Error(
        `Non-allowlisted metadata key "${firstKey}" is forbidden at ${path}.data.${firstKey}`
      );
    }
  }
  return { method: response.method, data: {} };
}

function validateKueMetadata (metadata, { path = '$.metadata' } = {}) {
  if (!isPlainObject(metadata)) {
    throw new Error(`Kue metadata at ${path} must be a plain object`);
  }
  assertAllowedKeysOnly(metadata, ALLOWED_KUE_METADATA_KEYS, { path, forbidTaskKeys: true });

  const target = assertSafeScalarString(metadata.target, 'Kue metadata.target', {
    pattern: SAFE_SHORT_ID_PATTERN,
    maxLength: 64
  });
  const username = assertSafeScalarString(metadata.username, 'Kue metadata.username', {
    maxLength: 128
  });
  const org = assertSafeScalarString(String(metadata.org), 'Kue metadata.org', {
    pattern: SAFE_SHORT_ID_PATTERN,
    maxLength: 64
  });
  if (typeof metadata.init !== 'boolean') {
    throw new Error(`Kue metadata.init must be a boolean at ${path}.init`);
  }
  if (typeof metadata.jobUpdated !== 'boolean') {
    throw new Error(`Kue metadata.jobUpdated must be a boolean at ${path}.jobUpdated`);
  }
  if (metadata.sendAttempts !== undefined) {
    if (!Number.isInteger(metadata.sendAttempts) || metadata.sendAttempts < 0) {
      throw new Error(`Kue metadata.sendAttempts must be a non-negative integer at ${path}`);
    }
  }

  return {
    target,
    username,
    org,
    init: metadata.init,
    jobUpdated: metadata.jobUpdated,
    ...(metadata.sendAttempts !== undefined ? { sendAttempts: metadata.sendAttempts } : {})
  };
}

function validateKueJobData (jobData, { path = '$' } = {}) {
  if (!isPlainObject(jobData)) {
    throw new Error('Metadata-only Kue job.data must be a plain object');
  }
  assertAllowedKeysOnly(jobData, ALLOWED_KUE_JOB_DATA_KEYS, { path, forbidTaskKeys: true });
  const message = validateKueMessagePayload(jobData.message, { path: `${path}.message` });
  const response = validateKueResponse(jobData.response, { path: `${path}.response` });
  const metadata = validateKueMetadata(jobData.metadata, { path: `${path}.metadata` });
  if (jobData.ignoreFailure !== undefined && typeof jobData.ignoreFailure !== 'boolean') {
    throw new Error('Kue job.data.ignoreFailure must be a boolean');
  }
  return {
    message,
    response,
    metadata,
    ...(jobData.ignoreFailure !== undefined ? { ignoreFailure: jobData.ignoreFailure } : {})
  };
}

function assertMetadataOnlyPayload (payload) {
  if (!isPlainObject(payload)) {
    throw new Error('Metadata-only Kue payload must be a plain object');
  }
  if ('message' in payload || 'metadata' in payload) {
    validateKueJobData(payload);
    return;
  }
  if ('fence' in payload) {
    validateKueMessagePayload(payload, { path: '$' });
    return;
  }
  if ('method' in payload) {
    validateKueResponse(payload, { path: '$' });
    return;
  }
  throw new Error('Kue payload does not match any allowlisted metadata-only schema');
}

function buildMetadataOnlyJobPayload (fields) {
  const fence = validateFenceFields(fields);
  const payload = { fence };
  assertMetadataOnlyPayload(payload);
  return payload;
}

async function createDurableIntent ({
  store,
  org,
  entityType,
  entityId,
  machineId,
  side = 'single',
  opId,
  revision,
  action = 'apply',
  intent = {},
  now = new Date()
}) {
  if (!store || typeof store.create !== 'function') {
    throw new Error('Durable outbox store is required');
  }
  if (org === null || org === undefined || typeof org === 'object') {
    throw new Error('Durable outbox org is required');
  }
  const safeOrg = assertSafeScalarString(String(org), 'Durable outbox org', {
    pattern: SAFE_SHORT_ID_PATTERN,
    maxLength: 64
  });
  const fence = validateFenceFields({
    opId,
    revision,
    entityType,
    entityId,
    machineId,
    side,
    action
  });
  const safeIntent = validateOutboxIntent(intent, { path: '$.intent' });

  const created = await store.create({
    opId: fence.opId,
    org: safeOrg,
    entityType: fence.entityType,
    entityId: fence.entityId,
    machineId: fence.machineId,
    side: fence.side,
    revision: fence.revision,
    action: fence.action,
    status: 'pending_enqueue',
    intent: safeIntent,
    kueJobId: null,
    enqueueAttempts: 0,
    lastEnqueueError: '',
    relayToken: null,
    relayLeaseExpiresAt: null,
    nextEnqueueAt: null,
    lastRelayAt: null,
    leaseRecoveredAt: null,
    dispatchToken: null,
    dispatchLeaseExpiresAt: null,
    dispatchedAt: null,
    completedAt: null,
    completedTaskCount: 0,
    totalTaskCount: 0,
    requiresSyncBarrier: false,
    syncBarrierClearedAt: null,
    completionAppliedAt: null,
    completionLastError: '',
    completionAttempts: 0,
    nextCompletionRetryAt: null,
    completionState: 'pending',
    completionClaimToken: null,
    completionLeaseExpiresAt: null,
    completionLeaseRecoveredAt: null,
    completionEscalatedAt: null,
    completionEscalationReason: '',
    lastError: '',
    createdAt: now,
    updatedAt: now
  });

  // Supersede older un-dispatched revisions for the same target entity+device.
  // Never supersedes 'ambiguous' records, which require an explicit sync barrier.
  if (typeof store.updateMany === 'function') {
    await store.updateMany(
      {
        entityType: fence.entityType,
        entityId: fence.entityId,
        machineId: fence.machineId,
        revision: { $lt: fence.revision },
        status: { $in: CLAIMABLE_STATUSES }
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
  }

  return created;
}

async function enqueueFromOutbox ({
  store,
  queue,
  opId,
  machineId,
  org,
  username = 'system',
  response = { method: 'fencedOutbox', data: {} },
  queueOptions = { priority: 'high', attempts: 1, removeOnComplete: true },
  now = new Date(),
  expectedRelayToken = null,
  nextEnqueueAtOnFailure = null,
  healthGate = null
}) {
  if (!store || typeof store.findOne !== 'function') {
    throw new Error('Durable outbox store is required');
  }
  if (!queue || typeof queue.addJob !== 'function') {
    throw new Error('Device queue adapter is required');
  }

  const record = await store.findOne({ opId, machineId });
  if (!record) {
    throw new Error(`Outbox intent not found for opId=${opId}, machineId=${machineId}`);
  }
  if (expectedRelayToken !== null) {
    if (record.status !== 'pending_enqueue' || record.relayToken !== expectedRelayToken) {
      throw new Error(`Outbox relay lease lost for opId=${opId}, machineId=${machineId}`);
    }
  } else if (!CLAIMABLE_STATUSES.includes(record.status)) {
    throw new Error(`Outbox intent ${opId} is not enqueueable in status "${record.status}"`);
  }

  const safeUsername = assertSafeScalarString(username, 'Kue username', { maxLength: 128 });
  const targetOrg = org !== undefined && org !== null ? org : record.org;
  if (targetOrg === null || targetOrg === undefined || typeof targetOrg === 'object') {
    throw new Error('Kue org must be a non-empty scalar identifier');
  }
  const safeOrg = assertSafeScalarString(String(targetOrg), 'Kue org', {
    pattern: SAFE_SHORT_ID_PATTERN,
    maxLength: 64
  });

  const metadataOnlyMessage = buildMetadataOnlyJobPayload({
    opId: record.opId,
    revision: record.revision,
    entityType: record.entityType,
    entityId: record.entityId,
    machineId: record.machineId,
    side: record.side || 'single',
    action: record.action
  });
  const safeResponse = validateKueResponse(response, { path: '$.response' });

  // Synchronous fail-closed worker lifecycle health gate immediately before queue.addJob
  // (zero awaits between this check and Redis/Kue enqueue).
  if (typeof healthGate === 'function') {
    healthGate({ operation: 'outbox relay enqueue' });
  }

  let job;
  try {
    job = await queue.addJob(
      record.machineId,
      safeUsername,
      safeOrg,
      metadataOnlyMessage,
      safeResponse,
      queueOptions
    );
  } catch (err) {
    const errMsg = err && err.message ? String(err.message) : String(err);
    const failureFilter = expectedRelayToken !== null
      ? {
          opId: record.opId,
          machineId: record.machineId,
          status: 'pending_enqueue',
          relayToken: expectedRelayToken
        }
      : {
          opId: record.opId,
          machineId: record.machineId,
          status: { $in: CLAIMABLE_STATUSES }
        };
    const failureSet = {
      lastEnqueueError: errMsg,
      updatedAt: now
    };
    if (expectedRelayToken !== null) {
      failureSet.relayToken = null;
      failureSet.relayLeaseExpiresAt = null;
    }
    if (nextEnqueueAtOnFailure instanceof Date) {
      failureSet.nextEnqueueAt = nextEnqueueAtOnFailure;
    }
    await store.updateOne(
      failureFilter,
      {
        $inc: { enqueueAttempts: 1 },
        $set: failureSet
      }
    );
    throw new EnqueueFailedError(
      `Failed to enqueue outbox opId=${record.opId}: ${errMsg}`,
      {
        opId: record.opId,
        revision: record.revision,
        machineId: record.machineId,
        cause: err
      }
    );
  }

  const jobIdStr = job && job.id !== undefined && job.id !== null ? String(job.id) : null;
  // CAS on pending_enqueue (and relayToken when relayed) so a fast broker that already
  // transitioned the record to dispatching/completed, or a newer relay worker that took over
  // an expired relay lease, is never regressed or clobbered.
  const successFilter = expectedRelayToken !== null
    ? {
        opId: record.opId,
        machineId: record.machineId,
        status: 'pending_enqueue',
        relayToken: expectedRelayToken
      }
    : {
        opId: record.opId,
        machineId: record.machineId,
        status: 'pending_enqueue'
      };
  await store.updateOne(
    successFilter,
    {
      $inc: { enqueueAttempts: 1 },
      $set: {
        status: 'queued',
        kueJobId: jobIdStr,
        lastEnqueueError: '',
        relayToken: null,
        relayLeaseExpiresAt: null,
        nextEnqueueAt: null,
        updatedAt: now
      }
    }
  );

  return job;
}

async function clearSyncBarrier ({
  store,
  entityType,
  entityId,
  machineId,
  now = new Date()
}) {
  if (!store || typeof store.updateMany !== 'function') {
    throw new Error('Durable outbox store with updateMany is required');
  }
  const safeEntityType = assertSafeScalarString(entityType, 'entityType', {
    pattern: SAFE_TYPE_PATTERN,
    maxLength: 32
  });
  const safeEntityId = assertSafeScalarString(String(entityId), 'entityId', {
    pattern: SAFE_SHORT_ID_PATTERN,
    maxLength: 64
  });
  const safeMachineId = assertSafeScalarString(machineId, 'machineId', {
    pattern: SAFE_SHORT_ID_PATTERN,
    maxLength: 64
  });

  return store.updateMany(
    {
      entityType: safeEntityType,
      entityId: safeEntityId,
      machineId: safeMachineId,
      status: 'ambiguous',
      requiresSyncBarrier: true
    },
    {
      $set: {
        requiresSyncBarrier: false,
        syncBarrierClearedAt: now,
        updatedAt: now
      }
    }
  );
}

module.exports = {
  FENCE_ENVELOPE_VERSION,
  CLAIMABLE_STATUSES,
  OUTBOX_INTENT_FIELD_SPECS,
  EnqueueFailedError,
  assertNoSecrets,
  assertMetadataOnlyPayload,
  validateFenceFields,
  validateOutboxIntent,
  validateKueMessagePayload,
  validateKueResponse,
  validateKueMetadata,
  validateKueJobData,
  buildMetadataOnlyJobPayload,
  createDurableIntent,
  enqueueFromOutbox,
  clearSyncBarrier
};
