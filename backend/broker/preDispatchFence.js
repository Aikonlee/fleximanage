// flexiWAN SD-WAN software - flexiEdge, flexiManage.
// For more information go to https://flexiwan.com
// Copyright (C) 2026  flexiWAN Ltd.

'use strict';

const crypto = require('crypto');
const mongoose = require('mongoose');
const DeviceDispatchOutbox = require('../models/deviceDispatchOutbox');
const cutoverGuard = require('./cutoverGuard');
const {
  CLAIMABLE_STATUSES,
  FENCE_ENVELOPE_VERSION,
  assertMetadataOnlyPayload,
  validateFenceFields
} = require('./dispatchOutbox');

const DEFAULT_DISPATCH_LEASE_MS = 60000;
const DEFAULT_COMPLETION_LEASE_MS = 30000;
const DEFAULT_COMPLETION_RETRY_BASE_MS = 1000;
const DEFAULT_COMPLETION_RETRY_MAX_MS = 60000;
const DEFAULT_MAX_COMPLETION_ATTEMPTS = 5;
const DEFAULT_COMPLETION_SWEEP_BATCH_SIZE = 50;
const TERMINAL_COMPLETION_STATUSES = Object.freeze([
  'completed',
  'failed',
  'ambiguous'
]);
const COMPLETION_PROJECTION_STATUSES = Object.freeze({
  APPLIED: 'applied',
  ALREADY_CONVERGED: 'already-converged',
  REJECTED: 'rejected'
});
const COMPLETION_PROJECTION_STATES = Object.freeze({
  PENDING: 'pending',
  APPLIED: 'applied',
  ESCALATED: 'escalated'
});
const PEM_BLOCK_PATTERN =
  /-----BEGIN [A-Z0-9 ]+-----[\s\S]*?-----END [A-Z0-9 ]+-----|-----BEGIN [A-Z0-9 ]+-----/gi;
const JWT_PATTERN = /eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g;
const HEX_SECRET_PATTERN = /[0-9a-f]{32,}/gi;
const OUTBOX_RECORD_ID_PATTERN = /^[a-fA-F0-9]{24}$/;

function normalizeOutboxRecordId (value) {
  if (value === null || value === undefined) return null;
  if (value instanceof mongoose.Types.ObjectId) {
    return value.toString();
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (OUTBOX_RECORD_ID_PATTERN.test(trimmed) && mongoose.Types.ObjectId.isValid(trimmed)) {
      return trimmed.toLowerCase();
    }
  }
  return null;
}

function sanitizeErrorMessage (message) {
  if (message === null || message === undefined) return '';
  return String(message)
    .replace(PEM_BLOCK_PATTERN, '[REDACTED]')
    .replace(JWT_PATTERN, '[REDACTED]')
    .replace(HEX_SECRET_PATTERN, '[REDACTED]');
}

const runtime = {
  outboxStore: null,
  hydrators: {},
  preSendValidators: {},
  completionHandlers: {},
  authoritativeRevisionProvider: null,
  dispatchLeaseMs: DEFAULT_DISPATCH_LEASE_MS,
  completionLeaseMs: DEFAULT_COMPLETION_LEASE_MS,
  completionRetryBaseMs: DEFAULT_COMPLETION_RETRY_BASE_MS,
  completionRetryMaxMs: DEFAULT_COMPLETION_RETRY_MAX_MS,
  maxCompletionAttempts: DEFAULT_MAX_COMPLETION_ATTEMPTS
};

function configureRuntime ({
  outboxStore = null,
  hydrators = {},
  preSendValidators = {},
  completionHandlers = {},
  authoritativeRevisionProvider = null,
  dispatchLeaseMs = DEFAULT_DISPATCH_LEASE_MS,
  completionLeaseMs = DEFAULT_COMPLETION_LEASE_MS,
  completionRetryBaseMs = DEFAULT_COMPLETION_RETRY_BASE_MS,
  completionRetryMaxMs = DEFAULT_COMPLETION_RETRY_MAX_MS,
  maxCompletionAttempts = DEFAULT_MAX_COMPLETION_ATTEMPTS
} = {}) {
  runtime.outboxStore = outboxStore;
  runtime.hydrators = { ...hydrators };
  runtime.preSendValidators = { ...preSendValidators };
  runtime.completionHandlers = { ...completionHandlers };
  runtime.authoritativeRevisionProvider = authoritativeRevisionProvider;
  runtime.dispatchLeaseMs = dispatchLeaseMs;
  runtime.completionLeaseMs =
    Number.isFinite(Number(completionLeaseMs)) && Number(completionLeaseMs) >= 1
      ? Number(completionLeaseMs)
      : DEFAULT_COMPLETION_LEASE_MS;
  runtime.completionRetryBaseMs = Math.max(0, Number(completionRetryBaseMs) || 0);
  runtime.completionRetryMaxMs = Math.max(
    runtime.completionRetryBaseMs,
    Number(completionRetryMaxMs) || 0
  );
  runtime.maxCompletionAttempts =
    Number.isInteger(maxCompletionAttempts) && maxCompletionAttempts >= 1
      ? maxCompletionAttempts
      : DEFAULT_MAX_COMPLETION_ATTEMPTS;
}

function resetRuntime () {
  runtime.outboxStore = null;
  runtime.hydrators = {};
  runtime.preSendValidators = {};
  runtime.completionHandlers = {};
  runtime.authoritativeRevisionProvider = null;
  runtime.dispatchLeaseMs = DEFAULT_DISPATCH_LEASE_MS;
  runtime.completionLeaseMs = DEFAULT_COMPLETION_LEASE_MS;
  runtime.completionRetryBaseMs = DEFAULT_COMPLETION_RETRY_BASE_MS;
  runtime.completionRetryMaxMs = DEFAULT_COMPLETION_RETRY_MAX_MS;
  runtime.maxCompletionAttempts = DEFAULT_MAX_COMPLETION_ATTEMPTS;
}

function getOutboxStore () {
  return runtime.outboxStore || DeviceDispatchOutbox;
}

function resolveHydrator (entityType) {
  if (Object.prototype.hasOwnProperty.call(runtime.hydrators, entityType)) {
    return runtime.hydrators[entityType];
  }
  if (entityType === 'tunnel') {
    const { hydrateTunnelOperation } = require('./tunnelOperationHydrator');
    return hydrateTunnelOperation;
  }
  return null;
}

function resolvePreSendValidator (entityType, hydrator = null) {
  if (Object.prototype.hasOwnProperty.call(runtime.preSendValidators, entityType)) {
    return runtime.preSendValidators[entityType];
  }
  if (hydrator && typeof hydrator.verifyPreSend === 'function') {
    return hydrator.verifyPreSend;
  }
  if (Object.prototype.hasOwnProperty.call(runtime.hydrators, entityType)) {
    const registered = runtime.hydrators[entityType];
    if (registered && typeof registered.verifyPreSend === 'function') {
      return registered.verifyPreSend;
    }
    return null;
  }
  if (entityType === 'tunnel') {
    const { revalidateTunnelOperation } = require('./tunnelOperationHydrator');
    return revalidateTunnelOperation;
  }
  return null;
}

function resolveCompletionHandler (entityType, hydrator = null) {
  if (Object.prototype.hasOwnProperty.call(runtime.completionHandlers, entityType)) {
    return runtime.completionHandlers[entityType];
  }
  if (hydrator && typeof hydrator.onOutcome === 'function') {
    return hydrator.onOutcome;
  }
  if (Object.prototype.hasOwnProperty.call(runtime.hydrators, entityType)) {
    const registered = runtime.hydrators[entityType];
    if (registered && typeof registered.onOutcome === 'function') {
      return registered.onOutcome;
    }
    return null;
  }
  if (entityType === 'tunnel') {
    const { handleFencedDispatchOutcome } = require('../deviceLogic/tunnelEndpointReprovision');
    return handleFencedDispatchOutcome;
  }
  return null;
}

function didCasModify (res) {
  if (!res || typeof res !== 'object') return false;
  if (typeof res.modifiedCount === 'number') return res.modifiedCount > 0;
  if (typeof res.nModified === 'number') return res.nModified > 0;
  if (typeof res.matchedCount === 'number') return res.matchedCount > 0;
  return false;
}

function buildDispatchCasFilter (fence, dispatchToken) {
  return {
    opId: fence.opId,
    machineId: fence.machineId,
    entityType: fence.entityType,
    entityId: fence.entityId,
    revision: fence.revision,
    status: 'dispatching',
    dispatchToken
  };
}

function classifyCompletionResult (result) {
  if (result && typeof result === 'object') {
    if (result.status === COMPLETION_PROJECTION_STATUSES.APPLIED) {
      return {
        status: COMPLETION_PROJECTION_STATUSES.APPLIED,
        proven: true,
        retryable: false,
        reason: ''
      };
    }
    if (result.status === COMPLETION_PROJECTION_STATUSES.ALREADY_CONVERGED) {
      return {
        status: COMPLETION_PROJECTION_STATUSES.ALREADY_CONVERGED,
        proven: true,
        retryable: false,
        reason: result.reason || 'already_converged'
      };
    }
    if (result.status === COMPLETION_PROJECTION_STATUSES.REJECTED) {
      return {
        status: COMPLETION_PROJECTION_STATUSES.REJECTED,
        proven: false,
        retryable: result.retryable !== false,
        reason: result.reason || 'completion_rejected'
      };
    }
  }
  return {
    status: COMPLETION_PROJECTION_STATUSES.REJECTED,
    proven: false,
    retryable: true,
    reason: result === null || result === undefined
      ? 'completion_handler_returned_noop'
      : 'completion_handler_unrecognized_result'
  };
}

function computeCompletionRetryDelayMs (attemptCount, { baseMs, maxMs }) {
  if (!Number.isInteger(attemptCount) || attemptCount <= 1 || baseMs <= 0) {
    return 0;
  }
  const exp = Math.min(attemptCount - 2, 16);
  const raw = baseMs * (2 ** exp);
  return Math.min(maxMs, raw);
}

function resolveEffectiveCompletionConfig ({
  completionLeaseMs = null,
  completionRetryBaseMs = null,
  completionRetryMaxMs = null,
  maxCompletionAttempts = null
} = {}) {
  const effectiveLeaseMs =
    completionLeaseMs !== null &&
    completionLeaseMs !== undefined &&
    Number.isFinite(Number(completionLeaseMs)) &&
    Number(completionLeaseMs) >= 1
      ? Number(completionLeaseMs)
      : runtime.completionLeaseMs;
  const effectiveBaseMs =
    completionRetryBaseMs !== null && completionRetryBaseMs !== undefined
      ? Math.max(0, Number(completionRetryBaseMs) || 0)
      : runtime.completionRetryBaseMs;
  const rawMaxMs =
    completionRetryMaxMs !== null && completionRetryMaxMs !== undefined
      ? Math.max(0, Number(completionRetryMaxMs) || 0)
      : runtime.completionRetryMaxMs;
  const effectiveMaxMs = Math.max(effectiveBaseMs, rawMaxMs);
  const effectiveMaxAttempts =
    Number.isInteger(maxCompletionAttempts) && maxCompletionAttempts >= 1
      ? maxCompletionAttempts
      : runtime.maxCompletionAttempts;
  return {
    effectiveLeaseMs,
    effectiveBaseMs,
    effectiveMaxMs,
    effectiveMaxAttempts
  };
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

function buildExpiredCompletionLeaseError (doc, now) {
  const expIso = doc && doc.completionLeaseExpiresAt
    ? new Date(doc.completionLeaseExpiresAt).toISOString()
    : 'missing-lease-timestamp';
  return (
    `Completion projection lease expired at ${expIso} (detected ${now.toISOString()}); ` +
    'recovered safely'
  );
}

/**
 * Atomically claims per-row completion projection ownership via single-document MongoDB CAS.
 * Increments `completionAttempts` atomically ONLY when `< maxCompletionAttempts`, while
 * acquiring a unique `completionClaimToken` and bounded `completionLeaseExpiresAt`.
 * Guarantees zero concurrent double projection while a lease is valid and strictly enforces
 * the attempt cap under arbitrary concurrent duplicates or sweep workers.
 */
async function claimCompletionProjection ({
  outboxStore,
  fence,
  outcome,
  now = new Date(),
  completionLeaseMs = null,
  maxCompletionAttempts = null
}) {
  if (!outboxStore || typeof outboxStore.findOneAndUpdate !== 'function') {
    return {
      claimed: false,
      record: null,
      completionClaimToken: null,
      leaseExpiresAt: null,
      recoveredExpiredLease: false,
      missingAtomicStore: true
    };
  }
  const { effectiveLeaseMs, effectiveMaxAttempts } = resolveEffectiveCompletionConfig({
    completionLeaseMs,
    maxCompletionAttempts
  });
  const claimNow = now instanceof Date ? now : new Date(now);
  const completionClaimToken = crypto.randomBytes(16).toString('hex');
  const leaseExpiresAt = new Date(claimNow.getTime() + effectiveLeaseMs);

  const baseFilter = {
    opId: fence.opId,
    machineId: fence.machineId,
    entityType: fence.entityType,
    entityId: fence.entityId,
    revision: fence.revision,
    status: outcome,
    completionAppliedAt: null,
    completionEscalatedAt: null,
    completionState: { $ne: COMPLETION_PROJECTION_STATES.ESCALATED }
  };
  const sharedGuards = [
    {
      $or: [
        { completionAttempts: { $lt: effectiveMaxAttempts } },
        { completionAttempts: { $exists: false } }
      ]
    },
    {
      $or: [
        { nextCompletionRetryAt: null },
        { nextCompletionRetryAt: { $lte: claimNow } }
      ]
    }
  ];

  const unheldClaim = await outboxStore.findOneAndUpdate(
    {
      ...baseFilter,
      completionClaimToken: null,
      completionLeaseExpiresAt: null,
      $and: sharedGuards
    },
    {
      $inc: { completionAttempts: 1 },
      $set: {
        completionClaimToken,
        completionLeaseExpiresAt: leaseExpiresAt,
        completionState: COMPLETION_PROJECTION_STATES.PENDING,
        updatedAt: claimNow
      }
    },
    { new: true }
  );
  if (unheldClaim) {
    return {
      claimed: true,
      record: unheldClaim,
      completionClaimToken,
      leaseExpiresAt,
      recoveredExpiredLease: false
    };
  }

  const reclaimed = await outboxStore.findOneAndUpdate(
    {
      ...baseFilter,
      completionLeaseExpiresAt: { $lte: claimNow },
      $and: sharedGuards
    },
    {
      $inc: { completionAttempts: 1 },
      $set: {
        completionClaimToken,
        completionLeaseExpiresAt: leaseExpiresAt,
        completionLeaseRecoveredAt: claimNow,
        completionState: COMPLETION_PROJECTION_STATES.PENDING,
        updatedAt: claimNow
      }
    },
    { new: true }
  );
  if (reclaimed) {
    return {
      claimed: true,
      record: reclaimed,
      completionClaimToken,
      leaseExpiresAt,
      recoveredExpiredLease: true
    };
  }

  return {
    claimed: false,
    record: null,
    completionClaimToken: null,
    leaseExpiresAt: null,
    recoveredExpiredLease: false
  };
}

async function escalateExhaustedCompletion ({
  outboxStore,
  fence,
  outcome,
  reason = 'completion_retry_budget_exhausted',
  errorMessage,
  now = new Date(),
  completionClaimToken = null,
  maxCompletionAttempts = null,
  logger = null
}) {
  if (!outboxStore || typeof outboxStore.updateOne !== 'function') {
    return { escalated: false };
  }
  const { effectiveMaxAttempts } = resolveEffectiveCompletionConfig({ maxCompletionAttempts });
  const escalateNow = now instanceof Date ? now : new Date(now);
  const safeReason = sanitizeErrorMessage(reason || 'completion_retry_budget_exhausted');
  const filter = {
    opId: fence.opId,
    machineId: fence.machineId,
    entityType: fence.entityType,
    entityId: fence.entityId,
    revision: fence.revision,
    status: outcome,
    completionAppliedAt: null
  };
  if (completionClaimToken !== null) {
    filter.completionClaimToken = completionClaimToken;
  } else {
    filter.completionEscalatedAt = null;
    filter.completionClaimToken = null;
    filter.completionAttempts = { $gte: effectiveMaxAttempts };
  }

  const updateFields = {
    completionClaimToken: null,
    completionLeaseExpiresAt: null,
    nextCompletionRetryAt: null,
    completionState: COMPLETION_PROJECTION_STATES.ESCALATED,
    completionEscalatedAt: escalateNow,
    completionEscalationReason: safeReason,
    updatedAt: escalateNow
  };
  if (errorMessage !== undefined) {
    updateFields.completionLastError = sanitizeErrorMessage(errorMessage);
  }

  let casModified = false;
  try {
    const res = await outboxStore.updateOne(filter, { $set: updateFields });
    casModified = didCasModify(res);
  } catch {
    casModified = false;
  }

  if (casModified && logger && typeof logger.warn === 'function') {
    logger.warn('Persisted completion projection escalation state after retry budget exhaustion', {
      params: {
        opId: fence.opId,
        revision: fence.revision,
        entityType: fence.entityType,
        entityId: fence.entityId,
        side: fence.side,
        outcome,
        reason: safeReason,
        maxCompletionAttempts: effectiveMaxAttempts
      }
    });
  }

  return {
    escalated: casModified,
    escalationReason: safeReason,
    escalatedAt: casModified ? escalateNow : null
  };
}

async function recordUnappliedCompletionAttempt ({
  outboxStore,
  fence,
  outcome,
  completionClaimToken,
  attemptCount,
  retryable = true,
  errorMessage,
  now = new Date(),
  completionRetryBaseMs = null,
  completionRetryMaxMs = null,
  maxCompletionAttempts = null
}) {
  const {
    effectiveBaseMs,
    effectiveMaxMs,
    effectiveMaxAttempts
  } = resolveEffectiveCompletionConfig({
    completionRetryBaseMs,
    completionRetryMaxMs,
    maxCompletionAttempts
  });
  const recordNow = now instanceof Date ? now : new Date(now);
  const budgetExhausted = attemptCount >= effectiveMaxAttempts;
  const shouldEscalate = budgetExhausted || retryable === false;
  const safeErrorMessage = sanitizeErrorMessage(errorMessage);
  const escalationReason = budgetExhausted
    ? 'completion_retry_budget_exhausted'
    : (shouldEscalate
        ? sanitizeErrorMessage(`non_retryable_rejection:${safeErrorMessage || 'rejected'}`)
        : '');
  const delayMs = shouldEscalate
    ? 0
    : computeCompletionRetryDelayMs(attemptCount, {
      baseMs: effectiveBaseMs,
      maxMs: effectiveMaxMs
    });
  const nextRetryAt = shouldEscalate ? null : new Date(recordNow.getTime() + delayMs);

  let casModified = false;
  if (outboxStore && typeof outboxStore.updateOne === 'function' && completionClaimToken) {
    const updateSet = {
      completionClaimToken: null,
      completionLeaseExpiresAt: null,
      completionLastError: safeErrorMessage,
      nextCompletionRetryAt: nextRetryAt,
      completionState: shouldEscalate
        ? COMPLETION_PROJECTION_STATES.ESCALATED
        : COMPLETION_PROJECTION_STATES.PENDING,
      updatedAt: recordNow
    };
    if (shouldEscalate) {
      updateSet.completionEscalatedAt = recordNow;
      updateSet.completionEscalationReason = escalationReason;
    }
    try {
      const res = await outboxStore.updateOne(
        {
          opId: fence.opId,
          machineId: fence.machineId,
          entityType: fence.entityType,
          entityId: fence.entityId,
          revision: fence.revision,
          status: outcome,
          completionAppliedAt: null,
          completionClaimToken
        },
        { $set: updateSet }
      );
      casModified = didCasModify(res);
    } catch {
      // If release/escalation write fails transiently, lease expires and is recovered durably.
      casModified = false;
    }
  }
  return {
    nextAttempts: attemptCount,
    budgetExhausted,
    escalated: shouldEscalate,
    escalationReason,
    nextRetryAt,
    casModified
  };
}

async function notifyCompletionOutcome ({
  completionHandler,
  outboxStore,
  record,
  fence,
  dispatchToken = null,
  jobId = null,
  outcome,
  errorMessage = '',
  requiresSyncBarrier = false,
  now = undefined,
  completionLeaseMs = null,
  completionRetryBaseMs = null,
  completionRetryMaxMs = null,
  maxCompletionAttempts = null,
  logger = null
}) {
  if (typeof completionHandler !== 'function') {
    return {
      invoked: false,
      applied: false,
      status: COMPLETION_PROJECTION_STATUSES.REJECTED,
      retryable: false,
      reason: 'no_completion_handler'
    };
  }
  if (!outboxStore || typeof outboxStore.findOneAndUpdate !== 'function') {
    return {
      invoked: false,
      applied: false,
      status: COMPLETION_PROJECTION_STATUSES.REJECTED,
      retryable: false,
      reason: 'outbox_store_missing_atomic_cas'
    };
  }

  const useExplicitNow = now instanceof Date;
  const claimNow = useExplicitNow ? now : new Date();
  const {
    effectiveLeaseMs,
    effectiveBaseMs,
    effectiveMaxMs,
    effectiveMaxAttempts
  } = resolveEffectiveCompletionConfig({
    completionLeaseMs,
    completionRetryBaseMs,
    completionRetryMaxMs,
    maxCompletionAttempts
  });

  const claim = await claimCompletionProjection({
    outboxStore,
    fence,
    outcome,
    now: claimNow,
    completionLeaseMs: effectiveLeaseMs,
    maxCompletionAttempts: effectiveMaxAttempts
  });

  if (!claim.claimed) {
    let current = null;
    if (typeof outboxStore.findOne === 'function') {
      try {
        current = await outboxStore.findOne({
          opId: fence.opId,
          machineId: fence.machineId,
          entityType: fence.entityType,
          entityId: fence.entityId,
          revision: fence.revision
        });
      } catch {
        current = null;
      }
    }

    if (!current || current.status !== outcome) {
      return {
        invoked: false,
        applied: false,
        status: COMPLETION_PROJECTION_STATUSES.REJECTED,
        retryable: false,
        reason: 'outbox_state_mismatch'
      };
    }
    if (current.completionAppliedAt) {
      return {
        invoked: false,
        applied: true,
        status: COMPLETION_PROJECTION_STATUSES.ALREADY_CONVERGED,
        alreadyConverged: true,
        reason: 'completion_already_applied'
      };
    }

    const currentAttempts =
      Number.isInteger(current.completionAttempts) && current.completionAttempts >= 0
        ? current.completionAttempts
        : 0;
    const isEscalated =
      Boolean(current.completionEscalatedAt) ||
      current.completionState === COMPLETION_PROJECTION_STATES.ESCALATED;
    if (isEscalated) {
      if (logger && typeof logger.warn === 'function') {
        logger.warn(
          'Fenced dispatch completion already in persistent escalated state; ' +
          'awaiting reconciliation',
          {
            params: {
              jobId: jobId != null ? String(jobId) : null,
              opId: fence.opId,
              revision: fence.revision,
              entityType: fence.entityType,
              entityId: fence.entityId,
              side: fence.side,
              outcome,
              completionAttempts: currentAttempts,
              maxCompletionAttempts: effectiveMaxAttempts,
              completionEscalationReason: current.completionEscalationReason || ''
            }
          }
        );
      }
      return {
        invoked: false,
        applied: false,
        status: COMPLETION_PROJECTION_STATUSES.REJECTED,
        retryable: false,
        throttled: true,
        escalated: true,
        reason: 'completion_retry_budget_exhausted'
      };
    }

    const activeLeaseUntil = current.completionLeaseExpiresAt
      ? new Date(current.completionLeaseExpiresAt)
      : null;
    if (
      current.completionClaimToken &&
      activeLeaseUntil &&
      !Number.isNaN(activeLeaseUntil.getTime()) &&
      activeLeaseUntil.getTime() > claimNow.getTime()
    ) {
      return {
        invoked: false,
        applied: false,
        status: COMPLETION_PROJECTION_STATUSES.REJECTED,
        retryable: true,
        throttled: true,
        reason: 'completion_projection_in_flight'
      };
    }

    if (currentAttempts >= effectiveMaxAttempts) {
      if (!current.completionClaimToken) {
        await escalateExhaustedCompletion({
          outboxStore,
          fence,
          outcome,
          reason: 'completion_retry_budget_exhausted',
          now: claimNow,
          completionClaimToken: null,
          maxCompletionAttempts: effectiveMaxAttempts,
          logger
        });
      }
      if (logger && typeof logger.warn === 'function') {
        logger.warn(
          'Fenced dispatch completion automatic retry budget exhausted; awaiting reconciliation',
          {
            params: {
              jobId: jobId != null ? String(jobId) : null,
              opId: fence.opId,
              revision: fence.revision,
              entityType: fence.entityType,
              entityId: fence.entityId,
              side: fence.side,
              outcome,
              completionAttempts: currentAttempts,
              maxCompletionAttempts: effectiveMaxAttempts
            }
          }
        );
      }
      return {
        invoked: false,
        applied: false,
        status: COMPLETION_PROJECTION_STATUSES.REJECTED,
        retryable: false,
        throttled: true,
        escalated: true,
        reason: 'completion_retry_budget_exhausted'
      };
    }

    const scheduledRetryAt = current.nextCompletionRetryAt
      ? new Date(current.nextCompletionRetryAt)
      : null;
    if (
      scheduledRetryAt &&
      !Number.isNaN(scheduledRetryAt.getTime()) &&
      scheduledRetryAt.getTime() > claimNow.getTime()
    ) {
      if (logger && typeof logger.info === 'function') {
        logger.info('Fenced dispatch completion retry deferred by bounded backoff window', {
          params: {
            jobId: jobId != null ? String(jobId) : null,
            opId: fence.opId,
            revision: fence.revision,
            entityType: fence.entityType,
            entityId: fence.entityId,
            side: fence.side,
            outcome,
            completionAttempts: currentAttempts,
            nextCompletionRetryAt: scheduledRetryAt.toISOString()
          }
        });
      }
      return {
        invoked: false,
        applied: false,
        status: COMPLETION_PROJECTION_STATUSES.REJECTED,
        retryable: true,
        throttled: true,
        reason: 'completion_retry_backoff_active'
      };
    }

    return {
      invoked: false,
      applied: false,
      status: COMPLETION_PROJECTION_STATUSES.REJECTED,
      retryable: true,
      throttled: true,
      reason: 'completion_claim_cas_missed'
    };
  }

  const claimedRecord = claim.record;
  const { completionClaimToken } = claim;
  const attemptCount =
    claimedRecord &&
    Number.isInteger(claimedRecord.completionAttempts) &&
    claimedRecord.completionAttempts >= 1
      ? claimedRecord.completionAttempts
      : 1;

  const claimedOutboxId = normalizeOutboxRecordId(claimedRecord && claimedRecord._id);
  const inputOutboxId = record ? normalizeOutboxRecordId(record._id) : claimedOutboxId;
  let preInvokeRejectReason = null;
  if (!claimedRecord || typeof claimedRecord !== 'object' || !claimedOutboxId) {
    preInvokeRejectReason = 'missing_or_invalid_outbox_record_id';
  } else if (record && (!inputOutboxId || inputOutboxId !== claimedOutboxId)) {
    preInvokeRejectReason = !inputOutboxId
      ? 'missing_or_invalid_outbox_record_id'
      : 'outbox_record_id_mismatch';
  } else if (
    !TERMINAL_COMPLETION_STATUSES.includes(claimedRecord.status) ||
    claimedRecord.status !== outcome ||
    claimedRecord.opId !== fence.opId ||
    claimedRecord.machineId !== fence.machineId ||
    claimedRecord.entityType !== fence.entityType ||
    String(claimedRecord.entityId) !== String(fence.entityId) ||
    claimedRecord.revision !== fence.revision ||
    (claimedRecord.side || 'single') !== (fence.side || 'single') ||
    claimedRecord.action !== fence.action ||
    claimedRecord.completionClaimToken !== completionClaimToken
  ) {
    preInvokeRejectReason = 'authoritative_outbox_verification_failed';
  }

  if (preInvokeRejectReason) {
    const finishNow = useExplicitNow ? now : new Date();
    const attemptState = await recordUnappliedCompletionAttempt({
      outboxStore,
      fence,
      outcome,
      completionClaimToken,
      attemptCount,
      retryable: false,
      errorMessage: preInvokeRejectReason,
      now: finishNow,
      completionRetryBaseMs: effectiveBaseMs,
      completionRetryMaxMs: effectiveMaxMs,
      maxCompletionAttempts: effectiveMaxAttempts
    });
    if (logger && typeof logger.warn === 'function') {
      logger.warn(
        'Broker rejected completion projection before handler due to outbox verification failure',
        {
          params: {
            jobId: jobId != null ? String(jobId) : null,
            opId: fence.opId,
            revision: fence.revision,
            entityType: fence.entityType,
            entityId: fence.entityId,
            side: fence.side,
            outcome,
            reason: preInvokeRejectReason
          }
        }
      );
    }
    return {
      invoked: false,
      applied: false,
      status: COMPLETION_PROJECTION_STATUSES.REJECTED,
      retryable: false,
      escalated: attemptState.escalated,
      nextCompletionRetryAt: attemptState.nextRetryAt,
      reason: preInvokeRejectReason
    };
  }

  const safeErrorMessage = sanitizeErrorMessage(errorMessage);
  try {
    const rawResult = await completionHandler({
      outcome,
      fence,
      record: claimedRecord,
      dispatchToken,
      completionClaimToken,
      jobId: jobId != null ? String(jobId) : null,
      errorMessage: safeErrorMessage,
      requiresSyncBarrier: Boolean(requiresSyncBarrier)
    });
    const classified = classifyCompletionResult(rawResult);
    const finishNow = useExplicitNow ? now : new Date();

    if (!classified.proven) {
      const safeReason = sanitizeErrorMessage(classified.reason);
      const attemptState = await recordUnappliedCompletionAttempt({
        outboxStore,
        fence,
        outcome,
        completionClaimToken,
        attemptCount,
        retryable: classified.retryable,
        errorMessage: safeReason,
        now: finishNow,
        completionRetryBaseMs: effectiveBaseMs,
        completionRetryMaxMs: effectiveMaxMs,
        maxCompletionAttempts: effectiveMaxAttempts
      });
      if (logger && typeof logger.warn === 'function') {
        logger.warn(
          attemptState.escalated
            ? 'Fenced dispatch completion projection exhausted budget; persisted escalated state'
            : 'Fenced dispatch completion handler did not prove projection; leaving retryable',
          {
            params: {
              jobId: jobId != null ? String(jobId) : null,
              opId: fence.opId,
              revision: fence.revision,
              entityType: fence.entityType,
              entityId: fence.entityId,
              side: fence.side,
              outcome,
              status: classified.status,
              reason: safeReason,
              completionAttempts: attemptState.nextAttempts,
              maxCompletionAttempts: effectiveMaxAttempts,
              escalated: attemptState.escalated,
              completionEscalationReason: attemptState.escalationReason || null,
              nextCompletionRetryAt: attemptState.nextRetryAt
                ? attemptState.nextRetryAt.toISOString()
                : null
            }
          }
        );
      }
      return {
        invoked: true,
        applied: false,
        status: COMPLETION_PROJECTION_STATUSES.REJECTED,
        retryable: !attemptState.escalated,
        escalated: attemptState.escalated,
        nextCompletionRetryAt: attemptState.nextRetryAt,
        reason: safeReason
      };
    }

    if (outboxStore && typeof outboxStore.updateOne === 'function') {
      try {
        await outboxStore.updateOne(
          {
            _id: claimedRecord._id,
            opId: fence.opId,
            machineId: fence.machineId,
            entityType: fence.entityType,
            entityId: fence.entityId,
            revision: fence.revision,
            status: outcome,
            completionAppliedAt: null,
            completionClaimToken
          },
          {
            $set: {
              completionAppliedAt: finishNow,
              completionState: COMPLETION_PROJECTION_STATES.APPLIED,
              completionClaimToken: null,
              completionLeaseExpiresAt: null,
              completionLastError: '',
              nextCompletionRetryAt: null,
              completionEscalatedAt: null,
              completionEscalationReason: '',
              updatedAt: finishNow
            }
          }
        );
      } catch {
        // Best-effort completion marker; target entity state is already projected.
      }
    }
    return {
      invoked: true,
      applied: true,
      status: classified.status,
      alreadyConverged: classified.status === COMPLETION_PROJECTION_STATUSES.ALREADY_CONVERGED
    };
  } catch (cbErr) {
    const finishNow = useExplicitNow ? now : new Date();
    const safeCbErr = sanitizeErrorMessage(cbErr && cbErr.message ? cbErr.message : cbErr);
    const attemptState = await recordUnappliedCompletionAttempt({
      outboxStore,
      fence,
      outcome,
      completionClaimToken,
      attemptCount,
      retryable: true,
      errorMessage: safeCbErr,
      now: finishNow,
      completionRetryBaseMs: effectiveBaseMs,
      completionRetryMaxMs: effectiveMaxMs,
      maxCompletionAttempts: effectiveMaxAttempts
    });
    if (logger && typeof logger.error === 'function') {
      logger.error('Fenced dispatch completion handler failed after outbox finalization', {
        params: {
          jobId: jobId != null ? String(jobId) : null,
          opId: fence.opId,
          revision: fence.revision,
          entityType: fence.entityType,
          entityId: fence.entityId,
          side: fence.side,
          outcome,
          completionAttempts: attemptState.nextAttempts,
          maxCompletionAttempts: effectiveMaxAttempts,
          escalated: attemptState.escalated,
          completionEscalationReason: attemptState.escalationReason || null,
          nextCompletionRetryAt: attemptState.nextRetryAt
            ? attemptState.nextRetryAt.toISOString()
            : null,
          err: safeCbErr
        }
      });
    }
    return {
      invoked: true,
      applied: false,
      status: COMPLETION_PROJECTION_STATUSES.REJECTED,
      retryable: !attemptState.escalated,
      escalated: attemptState.escalated,
      nextCompletionRetryAt: attemptState.nextRetryAt,
      error: safeCbErr
    };
  }
}

/**
 * Recovers expired completion projection leases via token-guarded single-document CAS.
 * If the dead worker already consumed the final allowed attempt (`completionAttempts >= cap`),
 * transitions the row directly into persistent `completionState: 'escalated'` so exhausted rows
 * never remain stuck in limbo. Otherwise releases the lease and schedules bounded retry.
 */
async function recoverExpiredCompletionLeases ({
  outboxStore = null,
  now = new Date(),
  batchSize = DEFAULT_COMPLETION_SWEEP_BATCH_SIZE,
  fallbackCompletionLeaseMs = null,
  completionRetryBaseMs = null,
  completionRetryMaxMs = null,
  maxCompletionAttempts = null,
  logger = null
} = {}) {
  const store = outboxStore || getOutboxStore();
  if (!store || typeof store.findOneAndUpdate !== 'function' || typeof store.find !== 'function') {
    throw new Error('Durable outbox store with find() and findOneAndUpdate() is required');
  }
  const recoverNow = now instanceof Date ? now : new Date(now);
  const {
    effectiveLeaseMs,
    effectiveBaseMs,
    effectiveMaxMs,
    effectiveMaxAttempts
  } = resolveEffectiveCompletionConfig({
    completionLeaseMs: fallbackCompletionLeaseMs,
    completionRetryBaseMs,
    completionRetryMaxMs,
    maxCompletionAttempts
  });
  const fallbackCutoff = new Date(recoverNow.getTime() - effectiveLeaseMs);

  const candidates = await queryStoreDocs(
    store,
    {
      status: { $in: TERMINAL_COMPLETION_STATUSES },
      completionAppliedAt: null,
      completionClaimToken: { $ne: null },
      $or: [
        { completionLeaseExpiresAt: { $lte: recoverNow } },
        {
          completionLeaseExpiresAt: null,
          updatedAt: { $lte: fallbackCutoff }
        }
      ]
    },
    { completionLeaseExpiresAt: 1, updatedAt: 1 },
    batchSize
  );

  const stats = {
    scanned: candidates.length,
    recovered: 0,
    escalated: 0,
    casMissed: 0,
    recoveredOps: []
  };

  for (const doc of candidates) {
    const casFilter = {
      opId: doc.opId,
      machineId: doc.machineId,
      entityType: doc.entityType,
      entityId: doc.entityId,
      revision: doc.revision,
      status: doc.status,
      completionAppliedAt: null,
      completionClaimToken: doc.completionClaimToken
    };
    if (doc.completionLeaseExpiresAt !== null && doc.completionLeaseExpiresAt !== undefined) {
      casFilter.completionLeaseExpiresAt = { $lte: recoverNow };
    } else {
      casFilter.completionLeaseExpiresAt = null;
      casFilter.updatedAt = { $lte: fallbackCutoff };
    }

    const attempts =
      Number.isInteger(doc.completionAttempts) && doc.completionAttempts >= 0
        ? doc.completionAttempts
        : 0;
    const budgetExhausted = attempts >= effectiveMaxAttempts;
    const expiredErr = buildExpiredCompletionLeaseError(doc, recoverNow);

    const updateSet = {
      completionClaimToken: null,
      completionLeaseExpiresAt: null,
      completionLeaseRecoveredAt: recoverNow,
      completionLastError: expiredErr,
      updatedAt: recoverNow
    };
    if (budgetExhausted) {
      updateSet.nextCompletionRetryAt = null;
      updateSet.completionState = COMPLETION_PROJECTION_STATES.ESCALATED;
      updateSet.completionEscalatedAt = recoverNow;
      updateSet.completionEscalationReason = 'completion_retry_budget_exhausted_after_lease_expiry';
    } else {
      const delayMs = computeCompletionRetryDelayMs(attempts, {
        baseMs: effectiveBaseMs,
        maxMs: effectiveMaxMs
      });
      updateSet.nextCompletionRetryAt = new Date(recoverNow.getTime() + delayMs);
      updateSet.completionState = COMPLETION_PROJECTION_STATES.PENDING;
    }

    const updated = await store.findOneAndUpdate(
      casFilter,
      { $set: updateSet },
      { new: true }
    );
    if (!updated) {
      stats.casMissed += 1;
      continue;
    }

    if (budgetExhausted) {
      stats.escalated += 1;
    } else {
      stats.recovered += 1;
    }
    stats.recoveredOps.push({
      opId: doc.opId,
      machineId: doc.machineId,
      revision: doc.revision,
      entityType: doc.entityType,
      entityId: doc.entityId,
      escalated: budgetExhausted
    });

    if (logger && typeof logger.warn === 'function') {
      logger.warn(
        budgetExhausted
          ? 'Recovered expired completion projection lease directly into persistent escalated state'
          : 'Recovered expired completion projection lease for bounded durable retry',
        {
          params: {
            opId: doc.opId,
            machineId: doc.machineId,
            revision: doc.revision,
            entityType: doc.entityType,
            entityId: doc.entityId,
            completionAttempts: attempts,
            maxCompletionAttempts: effectiveMaxAttempts,
            escalated: budgetExhausted
          }
        }
      );
    }
  }

  return stats;
}

/**
 * Durably scans and atomically claims terminal outbox rows with `completionAppliedAt: null`,
 * `completionEscalatedAt: null`, and `nextCompletionRetryAt` due (or null), projecting them
 * through the entity completion handler without requiring duplicate Kue deliveries.
 * Also recovers expired completion projection leases first and persists explicit escalation
 * state for any rows that have reached `maxCompletionAttempts`.
 */
async function processDueCompletionRetries ({
  outboxStore = null,
  now = new Date(),
  batchSize = DEFAULT_COMPLETION_SWEEP_BATCH_SIZE,
  completionLeaseMs = null,
  fallbackCompletionLeaseMs = null,
  completionRetryBaseMs = null,
  completionRetryMaxMs = null,
  maxCompletionAttempts = null,
  completionHandlerResolver = null,
  logger = null
} = {}) {
  const store = outboxStore || getOutboxStore();
  if (!store || typeof store.findOneAndUpdate !== 'function' || typeof store.find !== 'function') {
    throw new Error('Durable outbox store with find() and findOneAndUpdate() is required');
  }
  const sweepNow = now instanceof Date ? now : new Date(now);
  const {
    effectiveLeaseMs,
    effectiveBaseMs,
    effectiveMaxMs,
    effectiveMaxAttempts
  } = resolveEffectiveCompletionConfig({
    completionLeaseMs,
    completionRetryBaseMs,
    completionRetryMaxMs,
    maxCompletionAttempts
  });

  const leaseRecovery = await recoverExpiredCompletionLeases({
    outboxStore: store,
    now: sweepNow,
    batchSize,
    fallbackCompletionLeaseMs: fallbackCompletionLeaseMs || effectiveLeaseMs,
    completionRetryBaseMs: effectiveBaseMs,
    completionRetryMaxMs: effectiveMaxMs,
    maxCompletionAttempts: effectiveMaxAttempts,
    logger
  });

  const dueFilter = {
    status: { $in: TERMINAL_COMPLETION_STATUSES },
    completionAppliedAt: null,
    completionEscalatedAt: null,
    completionState: { $ne: COMPLETION_PROJECTION_STATES.ESCALATED },
    $and: [
      { $or: [{ nextCompletionRetryAt: null }, { nextCompletionRetryAt: { $lte: sweepNow } }] },
      {
        $or: [
          { completionClaimToken: null, completionLeaseExpiresAt: null },
          { completionLeaseExpiresAt: { $lte: sweepNow } }
        ]
      }
    ]
  };

  const candidates = await queryStoreDocs(
    store,
    dueFilter,
    { nextCompletionRetryAt: 1, updatedAt: 1 },
    batchSize
  );

  const stats = {
    scanned: candidates.length,
    leaseRecovery,
    applied: 0,
    alreadyConverged: 0,
    retried: 0,
    escalated: leaseRecovery.escalated,
    casMissed: 0,
    noHandler: 0,
    throttled: 0
  };

  for (const doc of candidates) {
    const fence = {
      version: FENCE_ENVELOPE_VERSION,
      opId: doc.opId,
      revision: doc.revision,
      entityType: doc.entityType,
      entityId: String(doc.entityId),
      machineId: doc.machineId,
      side: doc.side || 'single',
      action: doc.action
    };

    const attempts =
      Number.isInteger(doc.completionAttempts) && doc.completionAttempts >= 0
        ? doc.completionAttempts
        : 0;
    if (attempts >= effectiveMaxAttempts) {
      const esc = await escalateExhaustedCompletion({
        outboxStore: store,
        fence,
        outcome: doc.status,
        reason: 'completion_retry_budget_exhausted',
        now: sweepNow,
        completionClaimToken: null,
        maxCompletionAttempts: effectiveMaxAttempts,
        logger
      });
      if (esc.escalated) {
        stats.escalated += 1;
      } else {
        stats.casMissed += 1;
      }
      continue;
    }

    const handler = typeof completionHandlerResolver === 'function'
      ? completionHandlerResolver(doc.entityType, doc)
      : resolveCompletionHandler(doc.entityType);
    if (typeof handler !== 'function') {
      stats.noHandler += 1;
      continue;
    }

    const res = await notifyCompletionOutcome({
      completionHandler: handler,
      outboxStore: store,
      record: doc,
      fence,
      dispatchToken: null,
      jobId: doc.kueJobId || null,
      outcome: doc.status,
      errorMessage: doc.lastError || '',
      requiresSyncBarrier: doc.requiresSyncBarrier === true,
      now: sweepNow,
      completionLeaseMs: effectiveLeaseMs,
      completionRetryBaseMs: effectiveBaseMs,
      completionRetryMaxMs: effectiveMaxMs,
      maxCompletionAttempts: effectiveMaxAttempts,
      logger
    });

    if (res.applied) {
      if (res.alreadyConverged) {
        stats.alreadyConverged += 1;
      } else {
        stats.applied += 1;
      }
    } else if (res.escalated) {
      stats.escalated += 1;
    } else if (res.invoked) {
      stats.retried += 1;
    } else if (
      res.reason === 'completion_projection_in_flight' ||
      res.reason === 'completion_claim_cas_missed'
    ) {
      stats.casMissed += 1;
    } else {
      stats.throttled += 1;
    }
  }

  return stats;
}

async function projectLostLeaseIfAmbiguous ({
  completionHandler,
  outboxStore,
  fence,
  jobId,
  fallbackError,
  logger
}) {
  if (typeof completionHandler !== 'function' || !outboxStore ||
      typeof outboxStore.findOne !== 'function') {
    return;
  }
  try {
    const current = await outboxStore.findOne({
      opId: fence.opId,
      machineId: fence.machineId,
      entityType: fence.entityType,
      entityId: fence.entityId,
      revision: fence.revision
    });
    if (current && current.status === 'ambiguous' && !current.completionAppliedAt) {
      await notifyCompletionOutcome({
        completionHandler,
        outboxStore,
        record: current,
        fence,
        dispatchToken: null,
        jobId,
        outcome: 'ambiguous',
        errorMessage: current.lastError || fallbackError,
        requiresSyncBarrier: current.requiresSyncBarrier === true,
        logger
      });
    }
  } catch (err) {
    if (logger && typeof logger.warn === 'function') {
      logger.warn('Failed to inspect lost-lease outbox record for ambiguous projection', {
        params: {
          jobId: jobId != null ? String(jobId) : null,
          opId: fence.opId,
          revision: fence.revision,
          err: sanitizeErrorMessage(err && err.message ? err.message : err)
        }
      });
    }
  }
}

function isFencedJob (job) {
  return cutoverGuard.hasMalformedOrFencedIndicator(job);
}

function isPreDispatchFenceEnabled (configsObj) {
  if (!configsObj || typeof configsObj.get !== 'function') return false;
  return configsObj.get('brokerPreDispatchFenceEnabled', 'boolean') === true;
}

async function hasHigherRevision (outboxStore, fence) {
  const newer = await outboxStore.findOne({
    entityType: fence.entityType,
    entityId: fence.entityId,
    machineId: fence.machineId,
    revision: { $gt: fence.revision }
  });
  return Boolean(newer);
}

async function hasUnresolvedSyncBarrier (outboxStore, fence) {
  const barrier = await outboxStore.findOne({
    entityType: fence.entityType,
    entityId: fence.entityId,
    machineId: fence.machineId,
    status: 'ambiguous',
    requiresSyncBarrier: true
  });
  return Boolean(barrier);
}

async function hasInFlightDispatch (outboxStore, fence) {
  const inFlight = await outboxStore.findOne({
    entityType: fence.entityType,
    entityId: fence.entityId,
    machineId: fence.machineId,
    status: 'dispatching',
    opId: { $ne: fence.opId }
  });
  return Boolean(inFlight);
}

async function matchesAuthoritativeRevision (authoritativeRevisionProvider, fence) {
  if (typeof authoritativeRevisionProvider !== 'function') {
    return true;
  }
  const auth = await authoritativeRevisionProvider(fence);
  if (!auth) return false;
  if (auth.revision !== fence.revision) return false;
  if (auth.opId !== undefined && auth.opId !== fence.opId) return false;
  return true;
}

function checkPreSendWorkerHealth (configs, taskIndex) {
  try {
    cutoverGuard.assertWorkerHeartbeatHealthy({
      configs,
      operation: `fenced pre-send (task ${taskIndex || 1})`
    });
    return null;
  } catch (err) {
    return {
      allowed: false,
      reason: 'worker_heartbeat_unhealthy',
      staleRevision: false,
      failClosed: true,
      healthGateBlocked: true,
      code: (err && err.code) || 'WORKER_HEARTBEAT_LOST',
      errorMessage: sanitizeErrorMessage(err && err.message ? err.message : err)
    };
  }
}

async function verifyPreSendFence ({
  outboxStore,
  record = null,
  fence,
  dispatchToken,
  authoritativeRevisionProvider = null,
  preSendValidator = undefined,
  materializedSnapshot = null,
  configs = null,
  taskIndex = 0,
  sentTaskCount = 0,
  now
}) {
  // Final backend authoritative fence run after async hydration and immediately before socket
  // send (zero awaits between this returning { allowed: true } and synchronous socket.send).
  // Re-checks worker lifecycle heartbeat health, outbox state (higher revision, claim
  // ownership/lease, sync barrier, in-flight dispatch), AND authoritative entity/operation/
  // lifecycle state (preventing stale reprovision or slot-reuse sends if operationId/state/
  // lifecycleGeneration changes without a higher outbox revision).
  // Residual TOCTOU limit: bounded MongoDB rereads and pre-send health checks alone cannot
  // eliminate the irreducible window between the final check and socket.send(...) / remote
  // flexiagent execution; full post-check-to-socket and post-send fencing remains a device-side
  // (flexiagent) monotonic revision/generation gate.
  const useLiveClock = now === undefined;
  const checkTime = useLiveClock ? new Date() : now;

  const entryHealthFailure = checkPreSendWorkerHealth(configs, taskIndex);
  if (entryHealthFailure) {
    return entryHealthFailure;
  }

  if (await hasHigherRevision(outboxStore, fence)) {
    return { allowed: false, reason: 'superseded_before_send', staleRevision: true };
  }
  if (!(await matchesAuthoritativeRevision(authoritativeRevisionProvider, fence))) {
    return {
      allowed: false,
      reason: 'authoritative_revision_mismatch_before_send',
      staleRevision: true
    };
  }
  const owned = await outboxStore.findOne({
    opId: fence.opId,
    machineId: fence.machineId,
    entityType: fence.entityType,
    entityId: fence.entityId,
    revision: fence.revision,
    status: 'dispatching',
    dispatchToken
  });
  if (!owned) {
    return { allowed: false, reason: 'dispatch_claim_lost_before_send' };
  }
  if (
    owned.dispatchLeaseExpiresAt &&
    new Date(owned.dispatchLeaseExpiresAt).getTime() <= checkTime.getTime()
  ) {
    return { allowed: false, reason: 'dispatch_lease_expired_before_send' };
  }
  if (await hasUnresolvedSyncBarrier(outboxStore, fence)) {
    return { allowed: false, reason: 'sync_barrier_required' };
  }
  if (await hasInFlightDispatch(outboxStore, fence)) {
    return { allowed: false, reason: 'in_flight_dispatch_active' };
  }

  if (cutoverGuard.isScopedFencedReprovisionFence(fence)) {
    try {
      await cutoverGuard.assertFencedConsumerAdmission({
        configs,
        fence,
        phase: taskIndex <= 1 ? 'pre_first_task' : 'between_tasks',
        taskIndex,
        sentTaskCount
      });
    } catch (err) {
      return {
        allowed: false,
        reason: 'cutover_barrier_blocked',
        staleRevision: false,
        failClosed: true,
        code: (err && err.code) || 'CUTOVER_FENCED_CONSUMER_BLOCKED',
        errorMessage: sanitizeErrorMessage(err && err.message ? err.message : err)
      };
    }
  }

  const validator = preSendValidator !== undefined
    ? preSendValidator
    : resolvePreSendValidator(fence.entityType);
  if (typeof validator === 'function') {
    try {
      const entityCheck = await validator(record || owned, fence, {
        outboxStore,
        dispatchToken,
        authoritativeRevisionProvider,
        materializedSnapshot
      });
      if (entityCheck && entityCheck.allowed === false) {
        const isStale = entityCheck.staleRevision === true;
        return {
          allowed: false,
          reason: entityCheck.reason || (isStale
            ? 'authoritative_entity_stale_before_send'
            : 'authoritative_entity_invalid_before_send'),
          staleRevision: isStale,
          failClosed: !isStale,
          code: entityCheck.code || null,
          errorMessage: entityCheck.errorMessage
            ? sanitizeErrorMessage(entityCheck.errorMessage)
            : ''
        };
      }
    } catch (err) {
      const errMsg = sanitizeErrorMessage(err && err.message ? err.message : err);
      if (err && err.staleRevision === true) {
        return {
          allowed: false,
          reason: 'authoritative_entity_stale_before_send',
          staleRevision: true,
          failClosed: false,
          code: err.code || 'STALE_ENTITY',
          errorMessage: errMsg
        };
      }
      return {
        allowed: false,
        reason: 'authoritative_entity_invalid_before_send',
        staleRevision: false,
        failClosed: true,
        code: (err && err.code) || 'ENTITY_REVALIDATION_FAILED',
        errorMessage: errMsg
      };
    }

    // Fail-closed deadline guard: if the authoritative entity revalidation DB read stalled past
    // dispatchLeaseExpiresAt, refuse socket send and escalate to ambiguous + sync barrier.
    if (
      useLiveClock &&
      owned.dispatchLeaseExpiresAt &&
      new Date(owned.dispatchLeaseExpiresAt).getTime() <= Date.now()
    ) {
      return { allowed: false, reason: 'dispatch_lease_expired_before_send' };
    }
  }

  // Final synchronous worker lifecycle health gate immediately before returning { allowed: true }
  // (zero awaits between this check and socket.send).
  const finalHealthFailure = checkPreSendWorkerHealth(configs, taskIndex);
  if (finalHealthFailure) {
    return finalHealthFailure;
  }

  return { allowed: true };
}

async function claimForDispatch ({
  outboxStore,
  fence,
  authoritativeRevisionProvider = null,
  dispatchLeaseMs = DEFAULT_DISPATCH_LEASE_MS,
  now = new Date()
}) {
  // Step 0: Do not block replay of an already-terminal/ambiguous opId as a sync-barrier error;
  // it must short-circuit as a duplicate/non-claimable fenced no-op without replaying tasks.
  const existing = await outboxStore.findOne({
    opId: fence.opId,
    machineId: fence.machineId,
    entityType: fence.entityType,
    entityId: fence.entityId,
    revision: fence.revision
  });
  if (!existing || !CLAIMABLE_STATUSES.includes(existing.status)) {
    return {
      allowed: false,
      reason: 'duplicate_or_not_claimable',
      existingRecord: existing || null
    };
  }

  // Step 1: Pre-claim authoritative & higher-revision check
  const staleBeforeClaim = (await hasHigherRevision(outboxStore, fence)) ||
    !(await matchesAuthoritativeRevision(authoritativeRevisionProvider, fence));
  if (staleBeforeClaim) {
    await outboxStore.updateOne(
      {
        opId: fence.opId,
        machineId: fence.machineId,
        revision: fence.revision,
        status: { $in: CLAIMABLE_STATUSES }
      },
      {
        $set: {
          status: 'stale_rejected',
          relayToken: null,
          relayLeaseExpiresAt: null,
          nextEnqueueAt: null,
          updatedAt: now
        }
      }
    );
    return { allowed: false, reason: 'stale_revision' };
  }

  // Step 1b: Block new operations if an earlier partial dispatch requires a sync barrier,
  // or if another op for the same entity+device is still in-flight (including an un-reaped
  // expired dispatching lease).
  if (await hasUnresolvedSyncBarrier(outboxStore, fence)) {
    return { allowed: false, reason: 'sync_barrier_required' };
  }
  if (await hasInFlightDispatch(outboxStore, fence)) {
    return { allowed: false, reason: 'in_flight_dispatch_active' };
  }

  // Step 2: Single-document MongoDB CAS claim on (opId, machineId, entity, revision)
  const dispatchToken = crypto.randomBytes(16).toString('hex');
  const leaseExpiresAt = new Date(now.getTime() + dispatchLeaseMs);

  const claimed = await outboxStore.findOneAndUpdate(
    {
      opId: fence.opId,
      machineId: fence.machineId,
      entityType: fence.entityType,
      entityId: fence.entityId,
      revision: fence.revision,
      status: { $in: CLAIMABLE_STATUSES }
    },
    {
      $set: {
        status: 'dispatching',
        relayToken: null,
        relayLeaseExpiresAt: null,
        nextEnqueueAt: null,
        dispatchToken,
        dispatchLeaseExpiresAt: leaseExpiresAt,
        dispatchedAt: now,
        updatedAt: now
      }
    },
    { new: true }
  );

  if (!claimed) {
    return { allowed: false, reason: 'duplicate_or_not_claimable' };
  }

  // Step 3: Post-claim re-verification to close concurrent rev N+1 or sync-barrier window
  const supersededDuringClaim = (await hasHigherRevision(outboxStore, fence)) ||
    !(await matchesAuthoritativeRevision(authoritativeRevisionProvider, fence));
  if (supersededDuringClaim) {
    await outboxStore.updateOne(
      {
        opId: fence.opId,
        machineId: fence.machineId,
        status: 'dispatching',
        dispatchToken
      },
      {
        $set: {
          status: 'stale_rejected',
          dispatchToken: null,
          dispatchLeaseExpiresAt: null,
          updatedAt: new Date()
        }
      }
    );
    return { allowed: false, reason: 'superseded_during_claim' };
  }

  if (await hasUnresolvedSyncBarrier(outboxStore, fence)) {
    await outboxStore.updateOne(
      {
        opId: fence.opId,
        machineId: fence.machineId,
        status: 'dispatching',
        dispatchToken
      },
      {
        $set: {
          status: 'queued',
          dispatchToken: null,
          dispatchLeaseExpiresAt: null,
          updatedAt: new Date()
        }
      }
    );
    return { allowed: false, reason: 'sync_barrier_required' };
  }

  if (await hasInFlightDispatch(outboxStore, fence)) {
    await outboxStore.updateOne(
      {
        opId: fence.opId,
        machineId: fence.machineId,
        status: 'dispatching',
        dispatchToken
      },
      {
        $set: {
          status: 'queued',
          dispatchToken: null,
          dispatchLeaseExpiresAt: null,
          updatedAt: new Date()
        }
      }
    );
    return { allowed: false, reason: 'in_flight_dispatch_active' };
  }

  return {
    allowed: true,
    record: claimed,
    dispatchToken
  };
}

function isProvenPreSocketFailure (err, errMsg, { sendAttempted, sentTaskCount }) {
  // Connections.js lines 1611-1616: when !isSocketAlive(info?.socket) and jobid !== '',
  // deviceSendMessage rejects with Error('Socket Connection Error') without calling socket.send.
  // Only proven pre-socket when no prior task was sent and the first send attempt itself failed
  // with that exact non-timeout error.
  return (
    sendAttempted &&
    sentTaskCount === 0 &&
    errMsg === 'Socket Connection Error' &&
    !(err && err.type === 'timeout')
  );
}

function sendTaskViaDevUtils (devUtils, org, machineId, task, job, index, total) {
  return new Promise((resolve, reject) => {
    const step = devUtils.sendMsg(org, machineId, task, job, index, total);
    step(`Fenced task ${index}/${total}`, (err, result) => {
      if (err) return reject(err);
      return resolve(result);
    });
  });
}

async function processFencedJob (job, { configs, devUtils, logger } = {}) {
  if (!isPreDispatchFenceEnabled(configs)) {
    if (logger && typeof logger.warn === 'function') {
      logger.warn('Rejected fenced job because broker pre-dispatch fence is disabled', {
        params: { jobId: job && job.id }
      });
    }
    throw new Error('Broker pre-dispatch fence is disabled');
  }

  // Validate strict allowlisted metadata-only Kue job data fail-closed before Mongo or socket.
  assertMetadataOnlyPayload(job.data);

  const rawFence = job.data.message.fence;
  if (rawFence.version !== FENCE_ENVELOPE_VERSION) {
    throw new Error(`Unsupported fence envelope version: ${rawFence.version}`);
  }
  const fence = validateFenceFields(rawFence, { requireVersion: true });

  const targetMachineId = job.data.metadata && job.data.metadata.target;
  const org = job.data.metadata && job.data.metadata.org;
  if (targetMachineId !== fence.machineId) {
    throw new Error(
      `Fence machineId mismatch: metadata=${targetMachineId}, fence=${fence.machineId}`
    );
  }

  const assertFencedPreClaimHealth = (operation) => {
    try {
      cutoverGuard.assertWorkerHeartbeatHealthy({ configs, operation });
    } catch (healthErr) {
      healthErr.healthGateBlocked = true;
      healthErr.retrySafe = true;
      healthErr.ambiguous = false;
      healthErr.requiresSyncBarrier = false;
      healthErr.sentTaskCount = 0;
      throw healthErr;
    }
  };

  assertFencedPreClaimHealth('fenced job admission');

  if (cutoverGuard.isScopedFencedReprovisionFence(fence)) {
    await cutoverGuard.assertFencedConsumerAdmission({
      configs,
      fence,
      phase: 'pre_dispatch',
      taskIndex: 0,
      sentTaskCount: 0
    });
    assertFencedPreClaimHealth('fenced job claim');
  }

  const outboxStore = getOutboxStore();
  const claim = await claimForDispatch({
    outboxStore,
    fence,
    authoritativeRevisionProvider: runtime.authoritativeRevisionProvider,
    dispatchLeaseMs: runtime.dispatchLeaseMs
  });

  if (!claim.allowed) {
    if (
      claim.reason === 'sync_barrier_required' ||
      claim.reason === 'in_flight_dispatch_active'
    ) {
      if (logger && typeof logger.warn === 'function') {
        logger.warn('Pre-dispatch fence blocked job pending barrier or in-flight dispatch', {
          params: {
            jobId: job.id,
            opId: fence.opId,
            revision: fence.revision,
            entityType: fence.entityType,
            entityId: fence.entityId,
            reason: claim.reason
          }
        });
      }
      throw new Error(
        `Dispatch blocked (${claim.reason}) for opId=${fence.opId} ` +
        `on ${fence.entityType}:${fence.entityId}`
      );
    }

    // Idempotent crash-recovery projection: if a previous worker won Outbox CAS into a terminal
    // outcome ('completed' | 'failed' | 'ambiguous') and crashed/failed before projecting to the
    // authoritative entity (completionAppliedAt === null), a duplicate Kue delivery recovers ONLY
    // the entity projection with ZERO socket sends and ZERO hydration.
    if (
      claim.reason === 'duplicate_or_not_claimable' &&
      claim.existingRecord &&
      ['completed', 'failed', 'ambiguous'].includes(claim.existingRecord.status) &&
      !claim.existingRecord.completionAppliedAt
    ) {
      const recoveryHandler = resolveCompletionHandler(fence.entityType);
      if (typeof recoveryHandler === 'function') {
        await notifyCompletionOutcome({
          completionHandler: recoveryHandler,
          outboxStore,
          record: claim.existingRecord,
          fence,
          dispatchToken: null,
          jobId: job.id,
          outcome: claim.existingRecord.status,
          errorMessage: claim.existingRecord.lastError || '',
          requiresSyncBarrier: claim.existingRecord.requiresSyncBarrier === true,
          logger
        });
      }
    }

    if (logger && typeof logger.info === 'function') {
      logger.info('Pre-dispatch fence skipped stale or duplicate job', {
        params: {
          jobId: job.id,
          opId: fence.opId,
          revision: fence.revision,
          reason: claim.reason
        }
      });
    }
    return true;
  }

  const { record, dispatchToken } = claim;
  const jobIdStr = job && job.id != null ? String(job.id) : null;
  const hydrator = resolveHydrator(fence.entityType);
  const completionHandler = resolveCompletionHandler(fence.entityType, hydrator);
  if (typeof hydrator !== 'function') {
    const noHydratorMsg = `No in-memory hydrator registered for entityType=${fence.entityType}`;
    const noHydratorRes = await outboxStore.updateOne(
      buildDispatchCasFilter(fence, dispatchToken),
      {
        $set: {
          status: 'failed',
          dispatchToken: null,
          dispatchLeaseExpiresAt: null,
          lastError: noHydratorMsg,
          updatedAt: new Date()
        }
      }
    );
    if (didCasModify(noHydratorRes)) {
      await notifyCompletionOutcome({
        completionHandler,
        outboxStore,
        record,
        fence,
        dispatchToken,
        jobId: jobIdStr,
        outcome: 'failed',
        errorMessage: noHydratorMsg,
        requiresSyncBarrier: false,
        logger
      });
    }
    throw new Error(noHydratorMsg);
  }

  // Hydrate secrets/tasks strictly in broker memory; NEVER attach to job.data or persist to Redis.
  const preSendValidator = resolvePreSendValidator(fence.entityType, hydrator);
  let hydratedTasks = null;
  let materializedSnapshot = null;
  let sentTaskCount = 0;
  let totalTaskCount = 0;
  let sendAttempted = false;
  try {
    hydratedTasks = await hydrator(record, fence, {
      outboxStore,
      dispatchToken,
      authoritativeRevisionProvider: runtime.authoritativeRevisionProvider,
      onMaterializedSnapshot: (snapshot) => {
        materializedSnapshot = snapshot;
      }
    });
    if (!Array.isArray(hydratedTasks) || hydratedTasks.length === 0) {
      throw new Error(`Hydrator returned no tasks for opId=${fence.opId}`);
    }
    totalTaskCount = hydratedTasks.length;

    for (let i = 0; i < hydratedTasks.length; i++) {
      // Final authoritative pre-send fence after async hydration immediately before socket send.
      // Re-verifies outbox + authoritative entity operation/lifecycle state; note that bounded
      // rereads cannot close the residual post-check-to-socket TOCTOU window once the DB read
      // completes and bytes cross the socket boundary (requires edge-side revision fencing).
      const preSend = await verifyPreSendFence({
        outboxStore,
        record,
        fence,
        dispatchToken,
        authoritativeRevisionProvider: runtime.authoritativeRevisionProvider,
        preSendValidator,
        materializedSnapshot,
        configs,
        taskIndex: i + 1,
        sentTaskCount
      });

      if (!preSend.allowed) {
        const now = new Date();
        if (sentTaskCount === 0) {
          if (
            preSend.reason === 'sync_barrier_required' ||
            preSend.reason === 'in_flight_dispatch_active'
          ) {
            await outboxStore.updateOne(
              {
                opId: fence.opId,
                machineId: fence.machineId,
                status: 'dispatching',
                dispatchToken
              },
              {
                $set: {
                  status: 'queued',
                  dispatchToken: null,
                  dispatchLeaseExpiresAt: null,
                  updatedAt: now
                }
              }
            );
            const barrierErr = new Error(
              `Dispatch blocked (${preSend.reason}) before sending opId=${fence.opId}`
            );
            barrierErr.alreadyFinalized = true;
            throw barrierErr;
          }
          if (
            preSend.reason === 'dispatch_lease_expired_before_send' ||
            preSend.reason === 'dispatch_claim_lost_before_send'
          ) {
            const leaseErrMsg =
              `Pre-send fence aborted before task 1 (${preSend.reason}); ` +
              'marked ambiguous, sync barrier required';
            const leaseRes = await outboxStore.updateOne(
              buildDispatchCasFilter(fence, dispatchToken),
              {
                $set: {
                  status: 'ambiguous',
                  requiresSyncBarrier: true,
                  completedTaskCount: 0,
                  totalTaskCount,
                  dispatchToken: null,
                  dispatchLeaseExpiresAt: null,
                  lastError: leaseErrMsg,
                  updatedAt: now
                }
              }
            );
            if (didCasModify(leaseRes)) {
              await notifyCompletionOutcome({
                completionHandler,
                outboxStore,
                record,
                fence,
                dispatchToken,
                jobId: jobIdStr,
                outcome: 'ambiguous',
                errorMessage: leaseErrMsg,
                requiresSyncBarrier: true,
                logger
              });
            } else {
              await projectLostLeaseIfAmbiguous({
                completionHandler,
                outboxStore,
                fence,
                jobId: jobIdStr,
                fallbackError: leaseErrMsg,
                logger
              });
            }
            const leaseErr = new Error(leaseErrMsg);
            leaseErr.alreadyFinalized = true;
            throw leaseErr;
          }
          if (preSend.reason === 'worker_heartbeat_unhealthy') {
            const healthErrMsg = preSend.errorMessage ||
              `Worker lifecycle health check failed (${preSend.code || 'WORKER_HEARTBEAT_LOST'}) ` +
              `before task 1 for opId=${fence.opId}`;
            const releaseRes = await outboxStore.updateOne(
              buildDispatchCasFilter(fence, dispatchToken),
              {
                $set: {
                  status: 'queued',
                  dispatchToken: null,
                  dispatchLeaseExpiresAt: null,
                  lastError: healthErrMsg,
                  updatedAt: now
                }
              }
            );
            if (!didCasModify(releaseRes)) {
              await projectLostLeaseIfAmbiguous({
                completionHandler,
                outboxStore,
                fence,
                jobId: jobIdStr,
                fallbackError: healthErrMsg,
                logger
              });
            }
            if (logger && typeof logger.warn === 'function') {
              logger.warn(
                'Pre-send worker lifecycle health gate blocked fenced job before task 1; ' +
                'released claim back to queued for safe retry',
                {
                  params: {
                    jobId: job.id,
                    opId: fence.opId,
                    revision: fence.revision,
                    code: preSend.code || 'WORKER_HEARTBEAT_LOST'
                  }
                }
              );
            }
            const healthErr = new cutoverGuard.CutoverCompatibilityError(healthErrMsg, {
              code: preSend.code || 'WORKER_HEARTBEAT_LOST',
              status: 503,
              details: {
                opId: fence.opId,
                revision: fence.revision,
                sentTaskCount: 0,
                totalTaskCount,
                retrySafe: true
              }
            });
            healthErr.alreadyFinalized = true;
            healthErr.healthGateBlocked = true;
            healthErr.retrySafe = true;
            healthErr.ambiguous = false;
            healthErr.requiresSyncBarrier = false;
            healthErr.sentTaskCount = 0;
            healthErr.totalTaskCount = totalTaskCount;
            throw healthErr;
          }
          if (preSend.failClosed === true) {
            const failErrMsg = preSend.errorMessage ||
              `Pre-send authoritative entity fence failed (${preSend.reason}) before sending ` +
              `opId=${fence.opId}`;
            const failRes = await outboxStore.updateOne(
              buildDispatchCasFilter(fence, dispatchToken),
              {
                $set: {
                  status: 'failed',
                  completedTaskCount: 0,
                  totalTaskCount,
                  dispatchToken: null,
                  dispatchLeaseExpiresAt: null,
                  lastError: failErrMsg,
                  updatedAt: now
                }
              }
            );
            if (didCasModify(failRes)) {
              await notifyCompletionOutcome({
                completionHandler,
                outboxStore,
                record,
                fence,
                dispatchToken,
                jobId: jobIdStr,
                outcome: 'failed',
                errorMessage: failErrMsg,
                requiresSyncBarrier: false,
                logger
              });
            }
            if (logger && typeof logger.warn === 'function') {
              logger.warn('Pre-send authoritative entity fence failed closed before socket send', {
                params: {
                  jobId: job.id,
                  opId: fence.opId,
                  revision: fence.revision,
                  reason: preSend.reason,
                  code: preSend.code || 'ENTITY_REVALIDATION_FAILED'
                }
              });
            }
            const failErr = new Error(failErrMsg);
            failErr.alreadyFinalized = true;
            if (preSend.code) failErr.code = preSend.code;
            throw failErr;
          }
          await outboxStore.updateOne(
            buildDispatchCasFilter(fence, dispatchToken),
            {
              $set: {
                status: 'stale_rejected',
                completedTaskCount: 0,
                totalTaskCount,
                dispatchToken: null,
                dispatchLeaseExpiresAt: null,
                ...(preSend.errorMessage ? { lastError: preSend.errorMessage } : {}),
                updatedAt: now
              }
            }
          );
          if (logger && typeof logger.info === 'function') {
            logger.info('Post-hydration pre-send fence aborted stale job before socket send', {
              params: {
                jobId: job.id,
                opId: fence.opId,
                revision: fence.revision,
                reason: preSend.reason,
                ...(preSend.code ? { code: preSend.code } : {})
              }
            });
          }
          return true;
        }

        // Earlier tasks were already sent over the wire: mark ambiguous & require sync barrier.
        const midErrMsg =
          `Pre-send fence aborted mid-dispatch (${preSend.reason}) after ` +
          `${sentTaskCount}/${totalTaskCount} tasks; sync barrier required`;
        const midRes = await outboxStore.updateOne(
          buildDispatchCasFilter(fence, dispatchToken),
          {
            $set: {
              status: 'ambiguous',
              requiresSyncBarrier: true,
              completedTaskCount: sentTaskCount,
              totalTaskCount,
              dispatchToken: null,
              dispatchLeaseExpiresAt: null,
              lastError: midErrMsg,
              updatedAt: now
            }
          }
        );
        if (didCasModify(midRes)) {
          await notifyCompletionOutcome({
            completionHandler,
            outboxStore,
            record,
            fence,
            dispatchToken,
            jobId: jobIdStr,
            outcome: 'ambiguous',
            errorMessage: midErrMsg,
            requiresSyncBarrier: true,
            logger
          });
        } else {
          await projectLostLeaseIfAmbiguous({
            completionHandler,
            outboxStore,
            fence,
            jobId: jobIdStr,
            fallbackError: midErrMsg,
            logger
          });
        }
        const midErr = preSend.healthGateBlocked === true
          ? new cutoverGuard.CutoverCompatibilityError(midErrMsg, {
            code: preSend.code || 'WORKER_HEARTBEAT_LOST',
            status: 503,
            details: {
              opId: fence.opId,
              revision: fence.revision,
              sentTaskCount,
              totalTaskCount,
              ambiguous: true,
              requiresSyncBarrier: true,
              retrySafe: false
            }
          })
          : new Error(midErrMsg);
        midErr.alreadyFinalized = true;
        if (preSend.code && !midErr.code) midErr.code = preSend.code;
        if (preSend.healthGateBlocked === true) {
          midErr.healthGateBlocked = true;
          midErr.ambiguous = true;
          midErr.requiresSyncBarrier = true;
          midErr.retrySafe = false;
          midErr.sentTaskCount = sentTaskCount;
          midErr.totalTaskCount = totalTaskCount;
        }
        throw midErr;
      }

      sendAttempted = true;
      await sendTaskViaDevUtils(
        devUtils,
        org || record.org,
        fence.machineId,
        hydratedTasks[i],
        job,
        i + 1,
        hydratedTasks.length
      );
      sentTaskCount += 1;
    }

    const completedAt = new Date();
    const finalizeRes = await outboxStore.updateOne(
      buildDispatchCasFilter(fence, dispatchToken),
      {
        $set: {
          status: 'completed',
          completedAt,
          completedTaskCount: sentTaskCount,
          totalTaskCount,
          dispatchToken: null,
          dispatchLeaseExpiresAt: null,
          lastError: '',
          updatedAt: completedAt
        }
      }
    );
    if (!didCasModify(finalizeRes)) {
      const casLostMsg =
        'Broker completion CAS missed; dispatch lease already recovered or lost ' +
        `for opId=${fence.opId}`;
      if (logger && typeof logger.warn === 'function') {
        logger.warn('Broker completion CAS missed; dispatch lease already recovered or lost', {
          params: {
            jobId: job.id,
            opId: fence.opId,
            revision: fence.revision
          }
        });
      }
      // NEVER invoke side completion on a lost/expired lease CAS miss; if reaper already
      // recovered the outbox to ambiguous, project ambiguous safely to the authoritative entity.
      await projectLostLeaseIfAmbiguous({
        completionHandler,
        outboxStore,
        fence,
        jobId: jobIdStr,
        fallbackError: casLostMsg,
        logger
      });
      const casLostErr = new Error(casLostMsg);
      casLostErr.alreadyFinalized = true;
      throw casLostErr;
    }

    await notifyCompletionOutcome({
      completionHandler,
      outboxStore,
      record,
      fence,
      dispatchToken,
      jobId: jobIdStr,
      outcome: 'completed',
      errorMessage: '',
      requiresSyncBarrier: false,
      logger
    });

    if (typeof job.error === 'function') {
      job.error('');
    }
    return true;
  } catch (err) {
    if (err && err.alreadyFinalized) {
      throw err;
    }

    const rawErrMsg = err && err.message ? String(err.message) : String(err);
    const errMsg = sanitizeErrorMessage(rawErrMsg);
    const failedAt = new Date();

    if (!sendAttempted && sentTaskCount === 0 && err && err.staleRevision === true) {
      // Hydrator proved operation revision/generation was superseded before any socket send:
      // mark stale_rejected via dispatchToken CAS and resolve cleanly as a fenced no-op.
      await outboxStore.updateOne(
        buildDispatchCasFilter(fence, dispatchToken),
        {
          $set: {
            status: 'stale_rejected',
            completedTaskCount: 0,
            totalTaskCount,
            dispatchToken: null,
            dispatchLeaseExpiresAt: null,
            lastError: errMsg,
            updatedAt: failedAt
          }
        }
      );
      if (logger && typeof logger.info === 'function') {
        logger.info('Hydrator aborted stale or superseded operation before socket send', {
          params: {
            jobId: job.id,
            opId: fence.opId,
            revision: fence.revision,
            code: err.code || 'STALE_REVISION'
          }
        });
      }
      return true;
    }

    if (isProvenPreSocketFailure(err, errMsg, { sendAttempted, sentTaskCount })) {
      // Proven pre-socket error before any task reached socket.send (Connections.js 1611-1616):
      // safe to release claim back to queued without raising a sync barrier.
      await outboxStore.updateOne(
        buildDispatchCasFilter(fence, dispatchToken),
        {
          $set: {
            status: 'queued',
            dispatchToken: null,
            dispatchLeaseExpiresAt: null,
            lastError: errMsg,
            updatedAt: failedAt
          }
        }
      );
    } else if (sendAttempted || sentTaskCount > 0) {
      // A task may have reached socket.send (including first-task Send Timeout or any generic
      // post-send/unknown ACK error, or partial multi-task failure): device state is uncertain.
      // NEVER reset to queued or allow the next revision without reconciliation.
      // Mark ambiguous and require a sync barrier before further mutations.
      const ambiguityDetail = sentTaskCount > 0
        ? `partial dispatch after ${sentTaskCount}/${totalTaskCount} tasks`
        : `post-send or unknown ACK outcome on task 1/${totalTaskCount}`;
      const ambiguousErrMsg = `${errMsg} (${ambiguityDetail}; sync barrier required)`;
      const ambRes = await outboxStore.updateOne(
        buildDispatchCasFilter(fence, dispatchToken),
        {
          $set: {
            status: 'ambiguous',
            requiresSyncBarrier: true,
            completedTaskCount: sentTaskCount,
            totalTaskCount,
            dispatchToken: null,
            dispatchLeaseExpiresAt: null,
            lastError: ambiguousErrMsg,
            updatedAt: failedAt
          }
        }
      );
      if (didCasModify(ambRes)) {
        await notifyCompletionOutcome({
          completionHandler,
          outboxStore,
          record,
          fence,
          dispatchToken,
          jobId: jobIdStr,
          outcome: 'ambiguous',
          errorMessage: ambiguousErrMsg,
          requiresSyncBarrier: true,
          logger
        });
      } else {
        await projectLostLeaseIfAmbiguous({
          completionHandler,
          outboxStore,
          fence,
          jobId: jobIdStr,
          fallbackError: ambiguousErrMsg,
          logger
        });
      }
    } else {
      // Pre-send hydration or preparation error before any send was attempted:
      // no bytes crossed the socket boundary, so mark failed without a sync barrier.
      const preFailRes = await outboxStore.updateOne(
        buildDispatchCasFilter(fence, dispatchToken),
        {
          $set: {
            status: 'failed',
            completedTaskCount: 0,
            totalTaskCount,
            dispatchToken: null,
            dispatchLeaseExpiresAt: null,
            lastError: errMsg,
            updatedAt: failedAt
          }
        }
      );
      if (didCasModify(preFailRes)) {
        await notifyCompletionOutcome({
          completionHandler,
          outboxStore,
          record,
          fence,
          dispatchToken,
          jobId: jobIdStr,
          outcome: 'failed',
          errorMessage: errMsg,
          requiresSyncBarrier: false,
          logger
        });
      }
    }

    if (errMsg === 'Send Timeout' && typeof job.error === 'function' &&
        typeof job.failed === 'function') {
      job.error(errMsg);
      job.failed();
    }
    throw err;
  } finally {
    // Drop ephemeral references to in-memory hydrated secret payloads and snapshots.
    hydratedTasks = null;
    materializedSnapshot = null;
  }
}

module.exports = {
  DEFAULT_DISPATCH_LEASE_MS,
  DEFAULT_COMPLETION_LEASE_MS,
  DEFAULT_COMPLETION_RETRY_BASE_MS,
  DEFAULT_COMPLETION_RETRY_MAX_MS,
  DEFAULT_MAX_COMPLETION_ATTEMPTS,
  DEFAULT_COMPLETION_SWEEP_BATCH_SIZE,
  TERMINAL_COMPLETION_STATUSES,
  COMPLETION_PROJECTION_STATUSES,
  COMPLETION_PROJECTION_STATES,
  classifyCompletionResult,
  claimCompletionProjection,
  escalateExhaustedCompletion,
  recoverExpiredCompletionLeases,
  processDueCompletionRetries,
  configureRuntime,
  resetRuntime,
  getOutboxStore,
  isFencedJob,
  isPreDispatchFenceEnabled,
  verifyPreSendFence,
  claimForDispatch,
  processFencedJob
};
