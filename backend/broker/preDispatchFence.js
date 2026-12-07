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

const runtime = {
  outboxStore: null,
  hydrators: {},
  authoritativeRevisionProvider: null,
  dispatchLeaseMs: DEFAULT_DISPATCH_LEASE_MS
};

function configureRuntime ({
  outboxStore = null,
  hydrators = {},
  authoritativeRevisionProvider = null,
  dispatchLeaseMs = DEFAULT_DISPATCH_LEASE_MS
} = {}) {
  runtime.outboxStore = outboxStore;
  runtime.hydrators = { ...hydrators };
  runtime.authoritativeRevisionProvider = authoritativeRevisionProvider;
  runtime.dispatchLeaseMs = dispatchLeaseMs;
}

function resetRuntime () {
  runtime.outboxStore = null;
  runtime.hydrators = {};
  runtime.authoritativeRevisionProvider = null;
  runtime.dispatchLeaseMs = DEFAULT_DISPATCH_LEASE_MS;
}

function getOutboxStore () {
  return runtime.outboxStore || DeviceDispatchOutbox;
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

async function claimForDispatch ({
  outboxStore,
  fence,
  authoritativeRevisionProvider = null,
  dispatchLeaseMs = DEFAULT_DISPATCH_LEASE_MS,
  now = new Date()
}) {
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
          updatedAt: now
        }
      }
    );
    return { allowed: false, reason: 'stale_revision' };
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

  // Step 3: Post-claim re-verification to close concurrent rev N+1 insertion window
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

  return {
    allowed: true,
    record: claimed,
    dispatchToken
  };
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

  // Validate metadata-only payload fail-closed before touching Mongo or deviceSendMessage
  assertMetadataOnlyPayload(job.data);

  const rawFence = job.data.message.fence;
  if (rawFence.version !== FENCE_ENVELOPE_VERSION) {
    throw new Error(`Unsupported fence envelope version: ${rawFence.version}`);
  }
  const fence = validateFenceFields(rawFence);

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
  const hydrator = runtime.hydrators[fence.entityType];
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
          lastError: `No in-memory hydrator registered for entityType=${fence.entityType}`,
          updatedAt: new Date()
        }
      }
    );
    throw new Error(`No in-memory hydrator registered for entityType=${fence.entityType}`);
  }

  // Hydrate secrets/tasks strictly in broker memory; NEVER attach to job.data or persist to Redis.
  let hydratedTasks = null;
  try {
    hydratedTasks = await hydrator(record, fence);
    if (!Array.isArray(hydratedTasks) || hydratedTasks.length === 0) {
      throw new Error(`Hydrator returned no tasks for opId=${fence.opId}`);
    }

    for (let i = 0; i < hydratedTasks.length; i++) {
      await sendTaskViaDevUtils(
        devUtils,
        org || record.org,
        fence.machineId,
        hydratedTasks[i],
        job,
        i + 1,
        hydratedTasks.length
      );
    }

    const completedAt = new Date();
    await outboxStore.updateOne(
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
          lastError: '',
          updatedAt: completedAt
        }
      }
    );

    if (typeof job.error === 'function') {
      job.error('');
    }
    return true;
  } catch (err) {
    const errMsg = err && err.message ? String(err.message) : String(err);
    const failedAt = new Date();

    if (errMsg === 'Socket Connection Error') {
      // Pre-socket error: Connections.deviceSendMessage guaranteed nothing was written to wire.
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
    } else {
      // Post-socket or hydration error: mark failed to block blind replay.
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
    // Drop ephemeral references to in-memory hydrated secret payloads.
    hydratedTasks = null;
  }
}

module.exports = {
  DEFAULT_DISPATCH_LEASE_MS,
  configureRuntime,
  resetRuntime,
  isFencedJob,
  isPreDispatchFenceEnabled,
  claimForDispatch,
  processFencedJob
};
