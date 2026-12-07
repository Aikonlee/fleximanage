// flexiWAN SD-WAN software - flexiEdge, flexiManage.
// For more information go to https://flexiwan.com
// Copyright (C) 2026  flexiWAN Ltd.

'use strict';

const { SENSITIVE_KEY } = require('../utils/redact');

const FENCE_ENVELOPE_VERSION = 1;
const CLAIMABLE_STATUSES = ['pending_enqueue', 'queued'];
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

function assertNoSecrets (
  value,
  { forbidTaskKeys = false, path = '$', seen = new WeakSet() } = {}
) {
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
    const norm = normalizeKey(key);
    const childPath = `${path}.${key}`;
    if (forbidTaskKeys && FORBIDDEN_KUE_KEYS.has(norm)) {
      throw new Error(`Forbidden non-metadata key "${key}" in Kue payload at ${childPath}`);
    }
    if (SENSITIVE_KEY.test(key)) {
      throw new Error(`Sensitive secret key "${key}" is forbidden at ${childPath}`);
    }
    assertNoSecrets(child, { forbidTaskKeys, path: childPath, seen });
  }
}

function assertMetadataOnlyPayload (payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('Metadata-only Kue payload must be a plain object');
  }
  assertNoSecrets(payload, { forbidTaskKeys: true });
}

function validateFenceFields ({
  opId,
  revision,
  entityType,
  entityId,
  machineId,
  side = 'single',
  action
}) {
  if (typeof opId !== 'string' || !opId.trim()) {
    throw new Error('Fence opId must be a non-empty string');
  }
  if (!Number.isInteger(revision) || revision < 1) {
    throw new Error('Fence revision must be a positive integer');
  }
  if (typeof entityType !== 'string' || !entityType.trim()) {
    throw new Error('Fence entityType must be a non-empty string');
  }
  if (entityId === null || entityId === undefined || !String(entityId).trim()) {
    throw new Error('Fence entityId must be a non-empty identifier');
  }
  if (typeof machineId !== 'string' || !machineId.trim()) {
    throw new Error('Fence machineId must be a non-empty string');
  }
  if (!['single', 'deviceA', 'deviceB'].includes(side)) {
    throw new Error(`Invalid fence side "${side}"`);
  }
  if (typeof action !== 'string' || !action.trim()) {
    throw new Error('Fence action must be a non-empty string');
  }

  return {
    version: FENCE_ENVELOPE_VERSION,
    opId: opId.trim(),
    revision,
    entityType: entityType.trim(),
    entityId: String(entityId).trim(),
    machineId: machineId.trim(),
    side,
    action: action.trim()
  };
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
  if (org === null || org === undefined || !String(org).trim()) {
    throw new Error('Durable outbox org is required');
  }
  const fence = validateFenceFields({
    opId,
    revision,
    entityType,
    entityId,
    machineId,
    side,
    action
  });
  assertNoSecrets(intent, { forbidTaskKeys: false, path: '$.intent' });

  const created = await store.create({
    opId: fence.opId,
    org: String(org).trim(),
    entityType: fence.entityType,
    entityId: fence.entityId,
    machineId: fence.machineId,
    side: fence.side,
    revision: fence.revision,
    action: fence.action,
    status: 'pending_enqueue',
    intent,
    kueJobId: null,
    enqueueAttempts: 0,
    lastEnqueueError: '',
    dispatchToken: null,
    dispatchLeaseExpiresAt: null,
    dispatchedAt: null,
    completedAt: null,
    lastError: '',
    createdAt: now,
    updatedAt: now
  });

  // Supersede older un-dispatched revisions for the same target entity+device.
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
  now = new Date()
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
  if (!CLAIMABLE_STATUSES.includes(record.status)) {
    throw new Error(`Outbox intent ${opId} is not enqueueable in status "${record.status}"`);
  }

  const metadataOnlyMessage = buildMetadataOnlyJobPayload({
    opId: record.opId,
    revision: record.revision,
    entityType: record.entityType,
    entityId: record.entityId,
    machineId: record.machineId,
    side: record.side || 'single',
    action: record.action
  });
  assertMetadataOnlyPayload(response);

  let job;
  try {
    job = await queue.addJob(
      record.machineId,
      username,
      org || record.org,
      metadataOnlyMessage,
      response,
      queueOptions
    );
  } catch (err) {
    const errMsg = err && err.message ? String(err.message) : String(err);
    await store.updateOne(
      {
        opId: record.opId,
        machineId: record.machineId,
        status: { $in: CLAIMABLE_STATUSES }
      },
      {
        $inc: { enqueueAttempts: 1 },
        $set: {
          lastEnqueueError: errMsg,
          updatedAt: now
        }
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
  // CAS on pending_enqueue so a fast broker that already transitioned the record to
  // dispatching/completed is never regressed back to queued.
  await store.updateOne(
    {
      opId: record.opId,
      machineId: record.machineId,
      status: 'pending_enqueue'
    },
    {
      $inc: { enqueueAttempts: 1 },
      $set: {
        status: 'queued',
        kueJobId: jobIdStr,
        lastEnqueueError: '',
        updatedAt: now
      }
    }
  );

  return job;
}

module.exports = {
  FENCE_ENVELOPE_VERSION,
  CLAIMABLE_STATUSES,
  EnqueueFailedError,
  assertNoSecrets,
  assertMetadataOnlyPayload,
  validateFenceFields,
  buildMetadataOnlyJobPayload,
  createDurableIntent,
  enqueueFromOutbox
};
