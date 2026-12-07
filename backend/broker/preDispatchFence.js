// flexiWAN SD-WAN software - flexiEdge, flexiManage.
// For more information go to https://flexiwan.com
// Copyright (C) 2026  flexiWAN Ltd.

'use strict';

const crypto = require('crypto');
const DeviceDispatchOutbox = require('../models/deviceDispatchOutbox');
const {
  CLAIMABLE_STATUSES,
  FENCE_ENVELOPE_VERSION,
  assertMetadataOnlyPayload,
  validateFenceFields
} = require('./dispatchOutbox');

const DEFAULT_DISPATCH_LEASE_MS = 60000;
const PEM_BLOCK_PATTERN =
  /-----BEGIN [A-Z0-9 ]+-----[\s\S]*?-----END [A-Z0-9 ]+-----|-----BEGIN [A-Z0-9 ]+-----/gi;
const JWT_PATTERN = /eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g;
const HEX_SECRET_PATTERN = /[0-9a-f]{32,}/gi;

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
  authoritativeRevisionProvider: null,
  dispatchLeaseMs: DEFAULT_DISPATCH_LEASE_MS
};

function configureRuntime ({
  outboxStore = null,
  hydrators = {},
  preSendValidators = {},
  authoritativeRevisionProvider = null,
  dispatchLeaseMs = DEFAULT_DISPATCH_LEASE_MS
} = {}) {
  runtime.outboxStore = outboxStore;
  runtime.hydrators = { ...hydrators };
  runtime.preSendValidators = { ...preSendValidators };
  runtime.authoritativeRevisionProvider = authoritativeRevisionProvider;
  runtime.dispatchLeaseMs = dispatchLeaseMs;
}

function resetRuntime () {
  runtime.outboxStore = null;
  runtime.hydrators = {};
  runtime.preSendValidators = {};
  runtime.authoritativeRevisionProvider = null;
  runtime.dispatchLeaseMs = DEFAULT_DISPATCH_LEASE_MS;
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

function isFencedJob (job) {
  return Boolean(
    job &&
    job.data &&
    job.data.message &&
    typeof job.data.message === 'object' &&
    job.data.message.fence !== undefined &&
    job.data.message.fence !== null
  );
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

async function verifyPreSendFence ({
  outboxStore,
  record = null,
  fence,
  dispatchToken,
  authoritativeRevisionProvider = null,
  preSendValidator = undefined,
  materializedSnapshot = null,
  now
}) {
  // Final backend authoritative fence run after async hydration and immediately before socket
  // send (zero awaits between this returning { allowed: true } and synchronous socket.send).
  // Re-checks BOTH outbox state (higher revision, claim ownership/lease, sync barrier, in-flight
  // dispatch) AND authoritative entity/operation/lifecycle state (preventing stale reprovision
  // or slot-reuse sends if operationId/state/lifecycleGeneration changes without a higher outbox
  // revision).
  // Residual TOCTOU limit: bounded MongoDB rereads alone cannot eliminate the irreducible window
  // between the final DB read snapshot and socket.send(...) / remote flexiagent execution; full
  // post-check-to-socket and post-send fencing requires device-side (flexiagent) monotonic
  // revision/generation enforcement.
  const useLiveClock = now === undefined;
  const checkTime = useLiveClock ? new Date() : now;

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
    return { allowed: false, reason: 'duplicate_or_not_claimable' };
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
  const hydrator = resolveHydrator(fence.entityType);
  if (typeof hydrator !== 'function') {
    await outboxStore.updateOne(
      {
        opId: fence.opId,
        machineId: fence.machineId,
        status: 'dispatching',
        dispatchToken
      },
      {
        $set: {
          status: 'failed',
          dispatchToken: null,
          dispatchLeaseExpiresAt: null,
          lastError: `No in-memory hydrator registered for entityType=${fence.entityType}`,
          updatedAt: new Date()
        }
      }
    );
    throw new Error(`No in-memory hydrator registered for entityType=${fence.entityType}`);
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
        materializedSnapshot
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
            await outboxStore.updateOne(
              {
                opId: fence.opId,
                machineId: fence.machineId,
                status: 'dispatching',
                dispatchToken
              },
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
            const leaseErr = new Error(leaseErrMsg);
            leaseErr.alreadyFinalized = true;
            throw leaseErr;
          }
          if (preSend.failClosed === true) {
            const failErrMsg = preSend.errorMessage ||
              `Pre-send authoritative entity fence failed (${preSend.reason}) before sending ` +
              `opId=${fence.opId}`;
            await outboxStore.updateOne(
              {
                opId: fence.opId,
                machineId: fence.machineId,
                status: 'dispatching',
                dispatchToken
              },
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
            {
              opId: fence.opId,
              machineId: fence.machineId,
              status: 'dispatching',
              dispatchToken
            },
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
        await outboxStore.updateOne(
          {
            opId: fence.opId,
            machineId: fence.machineId,
            status: 'dispatching',
            dispatchToken
          },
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
        const midErr = new Error(midErrMsg);
        midErr.alreadyFinalized = true;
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
      {
        opId: fence.opId,
        machineId: fence.machineId,
        status: 'dispatching',
        dispatchToken
      },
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
    if (finalizeRes && finalizeRes.modifiedCount === 0 &&
        logger && typeof logger.warn === 'function') {
      logger.warn('Broker completion CAS missed; dispatch lease already recovered or lost', {
        params: {
          jobId: job.id,
          opId: fence.opId,
          revision: fence.revision
        }
      });
    }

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
        {
          opId: fence.opId,
          machineId: fence.machineId,
          status: 'dispatching',
          dispatchToken
        },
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
      await outboxStore.updateOne(
        {
          opId: fence.opId,
          machineId: fence.machineId,
          status: 'dispatching',
          dispatchToken
        },
        {
          $set: {
            status: 'ambiguous',
            requiresSyncBarrier: true,
            completedTaskCount: sentTaskCount,
            totalTaskCount,
            dispatchToken: null,
            dispatchLeaseExpiresAt: null,
            lastError: `${errMsg} (${ambiguityDetail}; sync barrier required)`,
            updatedAt: failedAt
          }
        }
      );
    } else {
      // Pre-send hydration or preparation error before any send was attempted:
      // no bytes crossed the socket boundary, so mark failed without a sync barrier.
      await outboxStore.updateOne(
        {
          opId: fence.opId,
          machineId: fence.machineId,
          status: 'dispatching',
          dispatchToken
        },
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
  configureRuntime,
  resetRuntime,
  isFencedJob,
  isPreDispatchFenceEnabled,
  verifyPreSendFence,
  claimForDispatch,
  processFencedJob
};
