// flexiWAN SD-WAN software - flexiEdge, flexiManage.
// For more information go to https://flexiwan.com
// Copyright (C) 2026  flexiWAN Ltd.

const crypto = require('crypto');
const mongoose = require('mongoose');
const configs = require('../configs')();
const Tunnels = require('../models/tunnels');
const connections = require('../websocket/Connections')();
const deviceQueues = require('../utils/deviceQueue')(
  configs.get('kuePrefix'),
  configs.get('redisUrl')
);
const logger = require('../logging/logging')({ module: module.filename, type: 'job' });
const {
  prepareTunnelAddJob,
  prepareTunnelRemoveJob
} = require('./tunnels');
const {
  getSameReachableLanSubnet,
  shouldUsePrivateTunnelIps
} = require('./tunnelEndpointSelection');

const DISPATCHER_METHOD = 'tunnelEndpointReprovision';

const IN_FLIGHT_STATES = new Set([
  'preparing',
  'queued',
  'rollback_preparing',
  'rollback_queued'
]);

const RECOVERABLE_FAILED_STATES = new Set([
  'partial_queue_failed',
  'failed',
  'rollback_failed'
]);

const TERMINAL_STATES = new Set([
  'completed',
  'rolled_back'
]);

const PREPARING_STALE_MS = 30000;

const DEVICE_POPULATE_FIELDS =
  '_id machineId name hostname versions interfaces IKEv2 bgp staticroutes';

function createHttpError (status, message, data = null) {
  const err = new Error(message);
  err.status = status;
  if (data !== null) err.data = data;
  return err;
}

function toPlain (value) {
  if (!value) return null;
  if (typeof value.toObject === 'function') return value.toObject();
  return value;
}

function toIdString (value) {
  if (value == null) return '';
  if (typeof value === 'string') return value;
  if (value instanceof mongoose.Types.ObjectId) return value.toString();
  if (typeof value === 'object' && value._id != null) return toIdString(value._id);
  return String(value);
}

function clonePlain (value) {
  if (value == null) return null;
  return JSON.parse(JSON.stringify(toPlain(value)));
}

function hasAllPskKeys (tunnelKeys) {
  if (!tunnelKeys || typeof tunnelKeys !== 'object') return false;
  return ['key1', 'key2', 'key3', 'key4'].every(
    k => typeof tunnelKeys[k] === 'string' && tunnelKeys[k].length > 0
  );
}

function validateTargetGuard (target) {
  if (!target || typeof target !== 'object' || Array.isArray(target)) {
    throw createHttpError(
      400,
      'Missing or invalid target guard (requires num, deviceA, deviceB, interfaceA, interfaceB)'
    );
  }
  const allowedKeys = ['num', 'deviceA', 'deviceB', 'interfaceA', 'interfaceB'];
  const keys = Object.keys(target);
  if (keys.length !== allowedKeys.length || !allowedKeys.every(k => keys.includes(k))) {
    throw createHttpError(
      400,
      'Target guard must specify exactly num, deviceA, deviceB, interfaceA, and interfaceB'
    );
  }

  const { num, deviceA, deviceB, interfaceA, interfaceB } = target;
  if (!Number.isInteger(num) || num < 0) {
    throw createHttpError(400, 'target.num must be a non-negative integer');
  }
  for (const [field, val] of [
    ['deviceA', deviceA],
    ['deviceB', deviceB],
    ['interfaceA', interfaceA],
    ['interfaceB', interfaceB]
  ]) {
    if (typeof val !== 'string' || !mongoose.Types.ObjectId.isValid(val)) {
      throw createHttpError(400, `target.${field} must be a valid ObjectId`);
    }
  }
  if (deviceA === deviceB) {
    throw createHttpError(400, 'target.deviceA and target.deviceB must be distinct devices');
  }

  return {
    num,
    deviceA,
    deviceB,
    interfaceA,
    interfaceB
  };
}

function matchesTargetGuard (tunnel, target) {
  return (
    tunnel.num === target.num &&
    toIdString(tunnel.deviceA) === target.deviceA &&
    toIdString(tunnel.deviceB) === target.deviceB &&
    toIdString(tunnel.interfaceA) === target.interfaceA &&
    toIdString(tunnel.interfaceB) === target.interfaceB
  );
}

function sanitizeSideState (side) {
  if (!side || typeof side !== 'object') return null;
  const plain = toPlain(side);
  return {
    machineId: plain.machineId || '',
    jobId: plain.jobId != null ? String(plain.jobId) : null,
    status: plain.status || 'pending',
    error: plain.error || '',
    updatedAt: plain.updatedAt || null
  };
}

function sanitizeReprovisionState (op) {
  if (!op || typeof op !== 'object') return null;
  const plain = toPlain(op);
  return {
    operationId: plain.operationId || '',
    action: plain.action || '',
    state: plain.state || '',
    previousUsePrivateEndpoints: plain.previousUsePrivateEndpoints === true,
    targetUsePrivateEndpoints: plain.targetUsePrivateEndpoints === true,
    requestedBy: plain.requestedBy || '',
    startedAt: plain.startedAt || null,
    updatedAt: plain.updatedAt || null,
    completedAt: plain.completedAt || null,
    lastError: plain.lastError || '',
    deviceA: sanitizeSideState(plain.deviceA),
    deviceB: sanitizeSideState(plain.deviceB)
  };
}

function sanitizeTunnelSummary (tunnel) {
  if (!tunnel || typeof tunnel !== 'object') return null;
  const plain = toPlain(tunnel);
  const adv = plain.advancedOptions ? toPlain(plain.advancedOptions) : {};
  return {
    _id: toIdString(plain._id),
    org: toIdString(plain.org),
    num: plain.num,
    isActive: plain.isActive === true,
    isPending: plain.isPending === true,
    pendingTunnelModification: plain.pendingTunnelModification === true,
    encryptionMethod: plain.encryptionMethod || '',
    deviceA: toIdString(plain.deviceA),
    deviceB: plain.deviceB ? toIdString(plain.deviceB) : null,
    interfaceA: toIdString(plain.interfaceA),
    interfaceB: plain.interfaceB ? toIdString(plain.interfaceB) : null,
    pathlabel: plain.pathlabel ? toIdString(plain.pathlabel) : null,
    advancedOptions: {
      mtu: adv.mtu ?? '',
      mssClamp: adv.mssClamp ?? '',
      ospfCost: adv.ospfCost ?? '',
      ospfArea: adv.ospfArea ?? '',
      routing: adv.routing ?? 'ospf',
      usePrivateEndpoints: adv.usePrivateEndpoints === true
    },
    endpointReprovision: sanitizeReprovisionState(plain.endpointReprovision)
  };
}

function findTunnelInterfaces (tunnel) {
  const ifcAId = toIdString(tunnel.interfaceA);
  const ifcBId = toIdString(tunnel.interfaceB);
  const ifcA = (tunnel.deviceA?.interfaces || []).find(
    ifc => toIdString(ifc._id) === ifcAId
  );
  const ifcB = (tunnel.deviceB?.interfaces || []).find(
    ifc => toIdString(ifc._id) === ifcBId
  );
  return { ifcA, ifcB };
}

function wrapAggregatedTasks (tasks) {
  if (tasks.length <= 1) return tasks;
  return [{
    entity: 'agent',
    message: 'aggregated',
    params: { requests: tasks }
  }];
}

function buildTunnelView (tunnel, usePrivateEndpoints) {
  const plainTunnel = toPlain(tunnel);
  const plainAdv = plainTunnel.advancedOptions ? { ...toPlain(plainTunnel.advancedOptions) } : {};
  return {
    ...plainTunnel,
    deviceA: toPlain(tunnel.deviceA),
    deviceB: toPlain(tunnel.deviceB),
    org: toPlain(tunnel.org),
    tunnelKeys: plainTunnel.tunnelKeys ? { ...toPlain(plainTunnel.tunnelKeys) } : null,
    advancedOptions: {
      ...plainAdv,
      usePrivateEndpoints: usePrivateEndpoints === true
    }
  };
}

async function prepareEndpointTasks (tunnel, usePrivateEndpoints) {
  const view = buildTunnelView(tunnel, usePrivateEndpoints);
  const [removeA, removeB] = await prepareTunnelRemoveJob(view, true);
  const [addA, addB] = await prepareTunnelAddJob(view, view.org, true);

  if (view.encryptionMethod === 'psk') {
    const addTaskA = addA.find(t => t.message === 'add-tunnel');
    const addTaskB = addB.find(t => t.message === 'add-tunnel');
    if (
      !addTaskA?.params?.ipsec ||
      !addTaskB?.params?.ipsec ||
      addTaskA.params.ipsec['local-sa']?.['crypto-key'] !== view.tunnelKeys.key1 ||
      addTaskA.params.ipsec['local-sa']?.['integr-key'] !== view.tunnelKeys.key2 ||
      addTaskA.params.ipsec['remote-sa']?.['crypto-key'] !== view.tunnelKeys.key3 ||
      addTaskA.params.ipsec['remote-sa']?.['integr-key'] !== view.tunnelKeys.key4
    ) {
      throw createHttpError(500, 'Prepared tunnel tasks did not preserve stored PSK keys');
    }
  }

  return {
    tasksA: wrapAggregatedTasks([...removeA, ...addA]),
    tasksB: wrapAggregatedTasks([...removeB, ...addB])
  };
}

async function loadPopulatedTunnel (tunnelId, orgList) {
  return Tunnels.findOne({
    _id: new mongoose.Types.ObjectId(tunnelId),
    org: { $in: orgList },
    isActive: true
  })
    .populate('deviceA', DEVICE_POPULATE_FIELDS)
    .populate('deviceB', DEVICE_POPULATE_FIELDS)
    .populate('org');
}

function buildAdvancedOptionsUpdate (tunnel, committedUsePrivate) {
  const plain = toPlain(tunnel);
  if (plain?.advancedOptions && typeof plain.advancedOptions === 'object') {
    return { 'advancedOptions.usePrivateEndpoints': committedUsePrivate === true };
  }
  return {
    advancedOptions: {
      usePrivateEndpoints: committedUsePrivate === true
    }
  };
}

function isSideSatisfied (side, allowNotRequired) {
  if (!side) return false;
  if (side.status === 'completed') return true;
  return allowNotRequired && side.status === 'not_required';
}

async function tryCommitOperation (tunnelDoc, operationId, expectedState) {
  const op = tunnelDoc?.endpointReprovision;
  if (!op || op.operationId !== operationId || op.state !== expectedState) {
    return tunnelDoc;
  }

  const isRollback = expectedState === 'rollback_queued';
  if (!isSideSatisfied(op.deviceA, isRollback) || !isSideSatisfied(op.deviceB, isRollback)) {
    return tunnelDoc;
  }

  const now = new Date();
  const committedUsePrivate = op.targetUsePrivateEndpoints === true;
  const terminalState = isRollback ? 'rolled_back' : 'completed';
  const sideCondition = isRollback ? { $in: ['completed', 'not_required'] } : 'completed';

  const committed = await Tunnels.findOneAndUpdate(
    {
      _id: tunnelDoc._id,
      org: toIdString(tunnelDoc.org),
      'endpointReprovision.operationId': operationId,
      'endpointReprovision.state': expectedState,
      'endpointReprovision.deviceA.status': sideCondition,
      'endpointReprovision.deviceB.status': sideCondition
    },
    {
      $set: {
        ...buildAdvancedOptionsUpdate(tunnelDoc, committedUsePrivate),
        pendingTunnelModification: false,
        'endpointReprovision.state': terminalState,
        'endpointReprovision.completedAt': now,
        'endpointReprovision.updatedAt': now,
        'endpointReprovision.lastError': ''
      }
    },
    { new: true }
  );

  if (committed) {
    logger.info('Tunnel endpoint reprovision converged and committed', {
      params: {
        tunnelId: toIdString(tunnelDoc._id),
        orgId: toIdString(tunnelDoc.org),
        num: tunnelDoc.num,
        operationId,
        state: terminalState,
        usePrivateEndpoints: committedUsePrivate
      }
    });
    return committed;
  }

  return tunnelDoc;
}

async function markSideFailed ({ tunnelId, orgId, operationId, side, status, errorMessage }) {
  if (!tunnelId || !orgId || !operationId || !['deviceA', 'deviceB'].includes(side)) {
    return null;
  }

  const now = new Date();
  const updated = await Tunnels.findOneAndUpdate(
    {
      _id: new mongoose.Types.ObjectId(tunnelId),
      org: orgId,
      'endpointReprovision.operationId': operationId,
      'endpointReprovision.state': { $nin: Array.from(TERMINAL_STATES) }
    },
    {
      $set: {
        [`endpointReprovision.${side}.status`]: status,
        [`endpointReprovision.${side}.error`]: errorMessage || 'Job failed',
        [`endpointReprovision.${side}.updatedAt`]: now,
        'endpointReprovision.lastError': errorMessage || 'Job failed',
        'endpointReprovision.updatedAt': now
      }
    },
    { new: true }
  );

  if (!updated || !updated.endpointReprovision) return null;

  const curState = updated.endpointReprovision.state;
  let nextState = curState;
  if (curState === 'queued' || curState === 'preparing') {
    nextState = 'failed';
  } else if (curState === 'rollback_queued' || curState === 'rollback_preparing') {
    nextState = 'rollback_failed';
  }

  if (nextState !== curState) {
    const failedDoc = await Tunnels.findOneAndUpdate(
      {
        _id: updated._id,
        org: orgId,
        'endpointReprovision.operationId': operationId,
        'endpointReprovision.state': curState
      },
      {
        $set: {
          'endpointReprovision.state': nextState,
          'endpointReprovision.updatedAt': new Date()
        }
      },
      { new: true }
    );
    return failedDoc || updated;
  }

  return updated;
}

/**
 * Dispatcher complete callback for tunnelEndpointReprovision jobs.
 * Never logs or handles key material.
 */
const complete = async (jobId, data) => {
  const payload = data && !data.operationId && data.data ? data.data : data;
  if (!payload || !payload.tunnelId || !payload.org || !payload.operationId ||
      !['deviceA', 'deviceB'].includes(payload.side)) {
    logger.warn('Tunnel endpoint reprovision complete callback received invalid payload', {
      params: { jobId: jobId != null ? String(jobId) : null }
    });
    return null;
  }

  const { tunnelId, org, operationId, side } = payload;
  const now = new Date();
  const jobIdStr = jobId != null ? String(jobId) : null;

  try {
    const updated = await Tunnels.findOneAndUpdate(
      {
        _id: new mongoose.Types.ObjectId(tunnelId),
        org,
        'endpointReprovision.operationId': operationId,
        'endpointReprovision.state': { $nin: Array.from(TERMINAL_STATES) },
        $or: [
          { [`endpointReprovision.${side}.jobId`]: jobIdStr },
          { [`endpointReprovision.${side}.jobId`]: null }
        ]
      },
      {
        $set: {
          [`endpointReprovision.${side}.jobId`]: jobIdStr,
          [`endpointReprovision.${side}.status`]: 'completed',
          [`endpointReprovision.${side}.error`]: '',
          [`endpointReprovision.${side}.updatedAt`]: now,
          'endpointReprovision.updatedAt': now
        }
      },
      { new: true }
    );

    if (!updated || !updated.endpointReprovision) {
      return null;
    }

    const opState = updated.endpointReprovision.state;
    if (opState === 'queued' || opState === 'rollback_queued') {
      return await tryCommitOperation(updated, operationId, opState);
    }

    return updated;
  } catch (err) {
    logger.error('Tunnel endpoint reprovision complete callback failed', {
      params: {
        tunnelId,
        org,
        operationId,
        side,
        jobId: jobIdStr,
        error: err.message
      }
    });
    return null;
  }
};

/**
 * Dispatcher and deviceQueue error callback for tunnelEndpointReprovision jobs.
 * Handles both dispatcher.error(jobId, data) and
 * deviceQueue.callErrorRegisteredCallback(jobId, response).
 */
const error = async (jobId, res) => {
  const payload = res && !res.operationId && res.data ? res.data : res;
  if (!payload || !payload.tunnelId || !payload.org || !payload.operationId ||
      !['deviceA', 'deviceB'].includes(payload.side)) {
    logger.warn('Tunnel endpoint reprovision error callback received invalid payload', {
      params: { jobId: jobId != null ? String(jobId) : null }
    });
    return null;
  }

  try {
    return await markSideFailed({
      tunnelId: payload.tunnelId,
      orgId: payload.org,
      operationId: payload.operationId,
      side: payload.side,
      status: 'failed',
      errorMessage: payload.error || 'Device reprovision job failed'
    });
  } catch (err) {
    logger.error('Tunnel endpoint reprovision error callback failed', {
      params: {
        tunnelId: payload.tunnelId,
        operationId: payload.operationId,
        side: payload.side,
        jobId: jobId != null ? String(jobId) : null,
        error: err.message
      }
    });
    return null;
  }
};

/**
 * DeviceQueue remove callback for tunnelEndpointReprovision jobs removed before completion.
 */
const remove = async (job) => {
  if (!job || job._state === 'complete') return null;
  const payload = job?.data?.response?.data;
  if (!payload || !payload.tunnelId || !payload.org || !payload.operationId ||
      !['deviceA', 'deviceB'].includes(payload.side)) {
    return null;
  }

  try {
    return await markSideFailed({
      tunnelId: payload.tunnelId,
      orgId: payload.org,
      operationId: payload.operationId,
      side: payload.side,
      status: 'removed',
      errorMessage: 'Job removed from queue before completion'
    });
  } catch (err) {
    logger.error('Tunnel endpoint reprovision remove callback failed', {
      params: {
        tunnelId: payload.tunnelId,
        operationId: payload.operationId,
        side: payload.side,
        jobId: job.id != null ? String(job.id) : null,
        error: err.message
      }
    });
    return null;
  }
};

async function readQueueJobSummary (jobId) {
  if (!jobId) return { state: null, error: null };
  try {
    const job = await deviceQueues.getJobById(jobId);
    if (!job) return { state: 'missing', error: null };
    return {
      state: job._state || null,
      error: typeof job._error === 'string' && job._error.length > 0 ? job._error : null
    };
  } catch (err) {
    logger.warn('Failed to inspect queue job state during readback', {
      params: { jobId: String(jobId), error: err.message }
    });
    return { state: 'unknown', error: err.message };
  }
}

/**
 * Reconciles an in-flight queued operation against live Kue job state in case a
 * broker callback was missed. Called before write transitions (never during GET).
 */
async function reconcileOperationFromQueue (tunnel, orgList) {
  const op = tunnel?.endpointReprovision;
  if (!op) {
    return tunnel;
  }

  const orgId = toIdString(tunnel.org);
  const tunnelId = toIdString(tunnel._id);

  // Recover a stale preparing state left behind by a crash or DB outage after lock acquisition
  if (op.state === 'preparing' || op.state === 'rollback_preparing') {
    const updatedMs = op.updatedAt ? new Date(op.updatedAt).getTime() : 0;
    const hasCallbackProgress = [op.deviceA?.status, op.deviceB?.status].some(
      s => ['completed', 'failed', 'removed'].includes(s)
    );
    if (hasCallbackProgress || (updatedMs > 0 && Date.now() - updatedMs > PREPARING_STALE_MS)) {
      const recoveredState = op.state === 'rollback_preparing'
        ? 'rollback_failed'
        : 'partial_queue_failed';
      await Tunnels.findOneAndUpdate(
        {
          _id: tunnel._id,
          org: orgId,
          'endpointReprovision.operationId': op.operationId,
          'endpointReprovision.state': op.state
        },
        {
          $set: {
            pendingTunnelModification: true,
            'endpointReprovision.state': recoveredState,
            'endpointReprovision.lastError': op.lastError ||
              'Interrupted during enqueue preparation; rollback required',
            'endpointReprovision.updatedAt': new Date()
          }
        },
        { new: true }
      );
      const reloaded = await loadPopulatedTunnel(tunnelId, orgList);
      return reloaded || tunnel;
    }
    return tunnel;
  }

  if (!['queued', 'rollback_queued'].includes(op.state)) {
    return tunnel;
  }

  let changed = false;

  for (const side of ['deviceA', 'deviceB']) {
    const sideInfo = op[side];
    if (!sideInfo || sideInfo.status !== 'queued' || !sideInfo.jobId) continue;

    const summary = await readQueueJobSummary(sideInfo.jobId);
    if (summary.state === 'complete') {
      await complete(sideInfo.jobId, {
        tunnelId,
        org: orgId,
        operationId: op.operationId,
        side
      });
      changed = true;
    } else if (summary.state === 'failed') {
      await markSideFailed({
        tunnelId,
        orgId,
        operationId: op.operationId,
        side,
        status: 'failed',
        errorMessage: summary.error || 'Job failed in device queue'
      });
      changed = true;
    } else if (summary.state === 'missing') {
      await markSideFailed({
        tunnelId,
        orgId,
        operationId: op.operationId,
        side,
        status: 'removed',
        errorMessage: 'Job missing from device queue before completion'
      });
      changed = true;
    }
  }

  if (!changed) return tunnel;
  const reloaded = await loadPopulatedTunnel(tunnelId, orgList);
  return reloaded || tunnel;
}

async function enqueueSideJob ({
  machineId,
  username,
  orgId,
  title,
  tasks,
  tunnelId,
  num,
  operationId,
  action,
  side,
  deviceId
}) {
  const job = await deviceQueues.addJob(
    machineId,
    username,
    orgId,
    { title, tasks },
    {
      method: DISPATCHER_METHOD,
      data: {
        tunnelId,
        org: orgId,
        num,
        operationId,
        action,
        side,
        deviceId,
        machineId
      }
    },
    { priority: 'normal', attempts: 1, removeOnComplete: false },
    null
  );
  if (!job || job.id == null) {
    throw new Error(`Device queue did not return a job ID for ${side}`);
  }
  return String(job.id);
}

async function finalizeQueuedState ({
  tunnelId,
  orgId,
  operationId,
  preparingState,
  queuedState,
  failedState,
  sideBUpdate
}) {
  const now = new Date();
  const updateSet = {
    'endpointReprovision.updatedAt': now
  };
  if (sideBUpdate) {
    updateSet['endpointReprovision.deviceB.jobId'] = sideBUpdate.jobId;
    updateSet['endpointReprovision.deviceB.status'] = sideBUpdate.status;
    updateSet['endpointReprovision.deviceB.error'] = '';
    updateSet['endpointReprovision.deviceB.updatedAt'] = now;
  }

  // First record deviceB jobId without clobbering deviceA (which may already have completed/failed)
  let doc = await Tunnels.findOneAndUpdate(
    {
      _id: new mongoose.Types.ObjectId(tunnelId),
      org: orgId,
      'endpointReprovision.operationId': operationId
    },
    { $set: updateSet },
    { new: true }
  );

  if (!doc || !doc.endpointReprovision) {
    throw createHttpError(500, 'Failed to persist queued endpoint reprovision state');
  }

  const op = doc.endpointReprovision;
  const anySideFailed = [op.deviceA?.status, op.deviceB?.status].some(
    s => s === 'failed' || s === 'removed'
  );

  if (op.state === preparingState) {
    const nextState = anySideFailed ? failedState : queuedState;
    const transitioned = await Tunnels.findOneAndUpdate(
      {
        _id: doc._id,
        org: orgId,
        'endpointReprovision.operationId': operationId,
        'endpointReprovision.state': preparingState
      },
      {
        $set: {
          'endpointReprovision.state': nextState,
          'endpointReprovision.updatedAt': new Date()
        }
      },
      { new: true }
    );
    if (transitioned) doc = transitioned;
  }

  // Handle ultra-fast completion if callbacks already completed all required sides
  if (doc.endpointReprovision?.state === queuedState) {
    doc = await tryCommitOperation(doc, operationId, queuedState);
  }

  return doc;
}

async function executeSideQueueSequence ({
  tunnel,
  orgId,
  operationId,
  action,
  user,
  targetUsePrivateEndpoints,
  needA,
  needB,
  preparingState,
  queuedState,
  partialFailState,
  priorPendingFlag,
  priorEndpointReprovision
}) {
  const tunnelId = toIdString(tunnel._id);
  const deviceA = tunnel.deviceA;
  const deviceB = tunnel.deviceB;
  const username = user?.username || 'system';
  const actionLabel = action === 'rollback' ? 'Rollback' : 'Reprovision';

  const restorePriorLockBeforeAnyJob = async () => {
    try {
      await Tunnels.updateOne(
        {
          _id: tunnel._id,
          org: orgId,
          'endpointReprovision.operationId': operationId
        },
        {
          $set: {
            pendingTunnelModification: priorPendingFlag === true,
            endpointReprovision: priorEndpointReprovision
          }
        }
      );
    } catch (restoreErr) {
      logger.error('Failed to release reprovision lock after pre-queue error', {
        params: { tunnelId, orgId, operationId, error: restoreErr.message }
      });
    }
  };

  let tasksA;
  let tasksB;
  try {
    const prepared = await prepareEndpointTasks(tunnel, targetUsePrivateEndpoints);
    tasksA = prepared.tasksA;
    tasksB = prepared.tasksB;
    // Also pre-validate that reverse restoration tasks can be built before touching queues
    if (action === 'reprovision') {
      const prevUsePrivate = tunnel.advancedOptions?.usePrivateEndpoints === true;
      await prepareEndpointTasks(tunnel, prevUsePrivate);
    }
  } catch (prepErr) {
    await restorePriorLockBeforeAnyJob();
    throw createHttpError(
      prepErr.status || 500,
      prepErr.message || 'Failed to prepare tunnel reprovision tasks'
    );
  }

  // Re-verify connectivity right before Queue A
  if (needA && !connections.isConnected(deviceA.machineId)) {
    await restorePriorLockBeforeAnyJob();
    throw createHttpError(
      409,
      `Device ${deviceA.hostname || deviceA.machineId} disconnected before queueing`
    );
  }
  if (needB && !connections.isConnected(deviceB.machineId)) {
    await restorePriorLockBeforeAnyJob();
    throw createHttpError(
      409,
      `Device ${deviceB.hostname || deviceB.machineId} disconnected before queueing`
    );
  }

  const jobIds = [];

  // Enqueue Device A
  let jobAId = null;
  if (needA) {
    try {
      jobAId = await enqueueSideJob({
        machineId: deviceA.machineId,
        username,
        orgId,
        title: `${actionLabel} tunnel #${tunnel.num} endpoints on ${deviceA.hostname}`,
        tasks: tasksA,
        tunnelId,
        num: tunnel.num,
        operationId,
        action,
        side: 'deviceA',
        deviceId: toIdString(deviceA._id)
      });
      jobIds.push(jobAId);
    } catch (errA) {
      const uncertainJobId = errA?.job?.id != null ? String(errA.job.id) : null;
      if (!uncertainJobId) {
        // Zero jobs were saved to queue: release lock cleanly
        await restorePriorLockBeforeAnyJob();
        throw createHttpError(502, `Failed to queue ${action} job for deviceA: ${errA.message}`);
      }

      // Kue saved the job before updateSyncState failed -> keep durable lock!
      const now = new Date();
      await Tunnels.updateOne(
        {
          _id: tunnel._id,
          org: orgId,
          'endpointReprovision.operationId': operationId
        },
        {
          $set: {
            pendingTunnelModification: true,
            'endpointReprovision.state': partialFailState,
            'endpointReprovision.lastError': errA.message,
            'endpointReprovision.updatedAt': now,
            'endpointReprovision.deviceA.jobId': uncertainJobId,
            'endpointReprovision.deviceA.status': 'enqueue_uncertain',
            'endpointReprovision.deviceA.error': errA.message,
            'endpointReprovision.deviceA.updatedAt': now,
            'endpointReprovision.deviceB.status': needB ? 'not_queued' : 'not_required',
            'endpointReprovision.deviceB.updatedAt': now
          }
        }
      );
      return {
        code: 502,
        body: {
          status: partialFailState,
          reprovisioned: false,
          rollbackRequired: true,
          operationId,
          ids: [uncertainJobId],
          message: `Device A job enqueue uncertain after queue save: ${errA.message}`
        }
      };
    }

    // Persist Job A ID durably before touching Device B
    try {
      const now = new Date();
      const persistedA = await Tunnels.findOneAndUpdate(
        {
          _id: tunnel._id,
          org: orgId,
          'endpointReprovision.operationId': operationId
        },
        {
          $set: {
            'endpointReprovision.deviceA.jobId': jobAId,
            'endpointReprovision.deviceA.status': 'queued',
            'endpointReprovision.deviceA.error': '',
            'endpointReprovision.deviceA.updatedAt': now,
            'endpointReprovision.updatedAt': now
          }
        },
        { new: true }
      );
      if (!persistedA) {
        throw new Error('Tunnel operation record missing while persisting job A');
      }
    } catch (persistAErr) {
      // Do NOT clear pendingTunnelModification; job A is already queued
      try {
        await Tunnels.updateOne(
          {
            _id: tunnel._id,
            org: orgId,
            'endpointReprovision.operationId': operationId
          },
          {
            $set: {
              pendingTunnelModification: true,
              'endpointReprovision.state': partialFailState,
              'endpointReprovision.lastError': persistAErr.message,
              'endpointReprovision.updatedAt': new Date()
            }
          }
        );
      } catch {
        // Primary DB write already failed; pendingTunnelModification stays true from lock
      }
      return {
        code: 500,
        body: {
          status: partialFailState,
          reprovisioned: false,
          rollbackRequired: true,
          operationId,
          ids: jobIds,
          message: `Job A queued but state persistence failed: ${persistAErr.message}`
        }
      };
    }
  }

  // Enqueue Device B (if required)
  let jobBId = null;
  if (needB) {
    if (!connections.isConnected(deviceB.machineId)) {
      const devBLabel = deviceB.hostname || deviceB.machineId;
      const reason = `Device ${devBLabel} disconnected before job enqueue`;
      const now = new Date();
      const partialDoc = await Tunnels.findOneAndUpdate(
        {
          _id: tunnel._id,
          org: orgId,
          'endpointReprovision.operationId': operationId
        },
        {
          $set: {
            pendingTunnelModification: true,
            'endpointReprovision.state': partialFailState,
            'endpointReprovision.lastError': reason,
            'endpointReprovision.updatedAt': now,
            'endpointReprovision.deviceB.jobId': null,
            'endpointReprovision.deviceB.status': 'enqueue_failed',
            'endpointReprovision.deviceB.error': reason,
            'endpointReprovision.deviceB.updatedAt': now
          }
        },
        { new: true }
      );
      return {
        code: 409,
        body: {
          status: partialFailState,
          reprovisioned: false,
          rollbackRequired: true,
          operationId,
          ids: jobIds,
          message: reason,
          tunnel: sanitizeTunnelSummary(partialDoc || tunnel),
          endpointReprovision: sanitizeReprovisionState(partialDoc?.endpointReprovision)
        }
      };
    }

    try {
      jobBId = await enqueueSideJob({
        machineId: deviceB.machineId,
        username,
        orgId,
        title: `${actionLabel} tunnel #${tunnel.num} endpoints on ${deviceB.hostname}`,
        tasks: tasksB,
        tunnelId,
        num: tunnel.num,
        operationId,
        action,
        side: 'deviceB',
        deviceId: toIdString(deviceB._id)
      });
      jobIds.push(jobBId);
    } catch (errB) {
      const uncertainBId = errB?.job?.id != null ? String(errB.job.id) : null;
      if (uncertainBId) jobIds.push(uncertainBId);
      const now = new Date();
      const partialDoc = await Tunnels.findOneAndUpdate(
        {
          _id: tunnel._id,
          org: orgId,
          'endpointReprovision.operationId': operationId
        },
        {
          $set: {
            pendingTunnelModification: true,
            'endpointReprovision.state': partialFailState,
            'endpointReprovision.lastError': errB.message,
            'endpointReprovision.updatedAt': now,
            'endpointReprovision.deviceB.jobId': uncertainBId,
            'endpointReprovision.deviceB.status': uncertainBId
              ? 'enqueue_uncertain'
              : 'enqueue_failed',
            'endpointReprovision.deviceB.error': errB.message,
            'endpointReprovision.deviceB.updatedAt': now
          }
        },
        { new: true }
      );
      return {
        code: 502,
        body: {
          status: partialFailState,
          reprovisioned: false,
          rollbackRequired: true,
          operationId,
          ids: jobIds,
          message: `Device A queued but device B enqueue failed: ${errB.message}`,
          tunnel: sanitizeTunnelSummary(partialDoc || tunnel),
          endpointReprovision: sanitizeReprovisionState(partialDoc?.endpointReprovision)
        }
      };
    }
  }

  // Finalize durable queued state without clobbering fast callbacks; keep pending=true
  let finalizedDoc;
  try {
    finalizedDoc = await finalizeQueuedState({
      tunnelId,
      orgId,
      operationId,
      preparingState,
      queuedState,
      failedState: action === 'rollback' ? 'rollback_failed' : 'failed',
      sideBUpdate: needB ? { jobId: jobBId, status: 'queued' } : null
    });
  } catch (persistBErr) {
    // Best-effort fallback to mark failed state with jobBId; pendingTunnelModification stays true
    try {
      const fallbackSet = {
        pendingTunnelModification: true,
        'endpointReprovision.state': partialFailState,
        'endpointReprovision.lastError': persistBErr.message,
        'endpointReprovision.updatedAt': new Date()
      };
      if (needB && jobBId) {
        fallbackSet['endpointReprovision.deviceB.jobId'] = jobBId;
        fallbackSet['endpointReprovision.deviceB.status'] = 'enqueue_uncertain';
        fallbackSet['endpointReprovision.deviceB.error'] = persistBErr.message;
        fallbackSet['endpointReprovision.deviceB.updatedAt'] = new Date();
      }
      await Tunnels.updateOne(
        {
          _id: tunnel._id,
          org: orgId,
          'endpointReprovision.operationId': operationId
        },
        { $set: fallbackSet }
      );
    } catch {
      // Primary DB write already failed; pendingTunnelModification stays true from lock
    }
    return {
      code: 500,
      body: {
        status: 'state_persist_failed',
        reprovisioned: false,
        rollbackRequired: true,
        operationId,
        ids: jobIds,
        message: `Jobs queued but durable state update failed: ${persistBErr.message}`
      }
    };
  }

  logger.info('Tunnel endpoint reprovision jobs queued', {
    params: {
      tunnelId,
      orgId,
      num: tunnel.num,
      operationId,
      action,
      ids: jobIds,
      state: finalizedDoc.endpointReprovision?.state
    }
  });

  return {
    code: 202,
    locationOrgId: orgId,
    body: {
      status: 'pending',
      reprovisioned: false,
      operationId,
      ids: jobIds,
      message: action === 'rollback'
        ? 'Tunnel endpoint rollback jobs queued; awaiting device completion'
        : 'Tunnel endpoint reprovision jobs queued for both devices; awaiting completion',
      tunnel: sanitizeTunnelSummary(finalizedDoc),
      endpointReprovision: sanitizeReprovisionState(finalizedDoc.endpointReprovision)
    }
  };
}

/**
 * Starts a narrowly scoped, single-tunnel in-place endpoint reprovision.
 */
async function startReprovision ({ tunnelId, orgList, usePrivateEndpoints, target, user }) {
  if (!tunnelId || !mongoose.Types.ObjectId.isValid(tunnelId)) {
    throw createHttpError(400, 'Invalid tunnel ID');
  }
  if (typeof usePrivateEndpoints !== 'boolean') {
    throw createHttpError(400, 'usePrivateEndpoints must be a boolean');
  }
  const guard = validateTargetGuard(target);

  let tunnel = await loadPopulatedTunnel(tunnelId, orgList);
  if (!tunnel) {
    throw createHttpError(404, 'Tunnel not found or already inactive');
  }

  tunnel = await reconcileOperationFromQueue(tunnel, orgList);

  const existingOp = tunnel.endpointReprovision;
  if (
    tunnel.pendingTunnelModification === true ||
    (existingOp && (IN_FLIGHT_STATES.has(existingOp.state) ||
      RECOVERABLE_FAILED_STATES.has(existingOp.state)))
  ) {
    throw createHttpError(
      409,
      existingOp && RECOVERABLE_FAILED_STATES.has(existingOp.state)
        ? `Previous tunnel endpoint operation ended in "${existingOp.state}"; rollback required`
        : 'Tunnel endpoint modification is already in progress',
      {
        tunnel: sanitizeTunnelSummary(tunnel),
        endpointReprovision: sanitizeReprovisionState(existingOp)
      }
    );
  }

  if (tunnel.peer || !tunnel.deviceA || !tunnel.deviceB) {
    throw createHttpError(
      400,
      'Endpoint reprovision is only supported for device-to-device tunnels'
    );
  }
  if (tunnel.isPending) {
    throw createHttpError(400, 'Cannot reprovision a pending tunnel');
  }
  if (!matchesTargetGuard(tunnel, guard)) {
    throw createHttpError(
      409,
      'Target guard mismatch: tunnel num, device order, or interface IDs do not match'
    );
  }

  if (tunnel.encryptionMethod === 'psk' && !hasAllPskKeys(tunnel.tunnelKeys)) {
    throw createHttpError(
      400,
      'Tunnel is missing stored PSK keys; refusing to reprovision or regenerate keys'
    );
  }

  const { ifcA, ifcB } = findTunnelInterfaces(tunnel);
  if (!ifcA || !ifcB) {
    throw createHttpError(400, 'Tunnel WAN interfaces not found on participating devices');
  }

  if (usePrivateEndpoints === true && !getSameReachableLanSubnet(ifcA, ifcB)) {
    throw createHttpError(
      400,
      'Private endpoints require both WAN interfaces to have distinct usable host IPs ' +
      'in the exact same private IPv4 subnet with the exact same valid gateway'
    );
  }

  const prevUsePrivate = tunnel.advancedOptions?.usePrivateEndpoints === true;
  if (prevUsePrivate === usePrivateEndpoints) {
    return {
      code: 200,
      body: {
        status: 'no_change',
        reprovisioned: false,
        ids: [],
        message: 'Tunnel endpoint mode is already set to the requested value',
        tunnel: sanitizeTunnelSummary(tunnel),
        endpointReprovision: sanitizeReprovisionState(tunnel.endpointReprovision)
      }
    };
  }

  const prevEffective = shouldUsePrivateTunnelIps(ifcA, ifcB, {
    advancedOptions: tunnel.advancedOptions
  });
  const nextEffective = shouldUsePrivateTunnelIps(ifcA, ifcB, {
    advancedOptions: {
      ...(tunnel.advancedOptions ? toPlain(tunnel.advancedOptions) : {}),
      usePrivateEndpoints
    }
  });

  const orgId = toIdString(tunnel.org);
  const atomicTargetFilter = {
    _id: tunnel._id,
    org: { $in: orgList },
    num: guard.num,
    deviceA: new mongoose.Types.ObjectId(guard.deviceA),
    deviceB: new mongoose.Types.ObjectId(guard.deviceB),
    interfaceA: new mongoose.Types.ObjectId(guard.interfaceA),
    interfaceB: new mongoose.Types.ObjectId(guard.interfaceB),
    isActive: true,
    peer: null,
    isPending: { $ne: true },
    pendingTunnelModification: { $ne: true }
  };

  if (prevEffective === nextEffective) {
    const updatedNoReprov = await Tunnels.findOneAndUpdate(
      atomicTargetFilter,
      { $set: buildAdvancedOptionsUpdate(tunnel, usePrivateEndpoints) },
      { new: true }
    );
    if (!updatedNoReprov) {
      throw createHttpError(409, 'Tunnel state changed or modification is already in progress');
    }
    return {
      code: 200,
      body: {
        status: 'no_change',
        reprovisioned: false,
        ids: [],
        message: 'Tunnel endpoint preference updated; effective endpoints unchanged',
        tunnel: sanitizeTunnelSummary(updatedNoReprov),
        endpointReprovision: sanitizeReprovisionState(updatedNoReprov.endpointReprovision)
      }
    };
  }

  if (!connections.isConnected(tunnel.deviceA.machineId)) {
    throw createHttpError(
      409,
      `Device ${tunnel.deviceA.hostname || tunnel.deviceA.machineId} is not connected`
    );
  }
  if (!connections.isConnected(tunnel.deviceB.machineId)) {
    throw createHttpError(
      409,
      `Device ${tunnel.deviceB.hostname || tunnel.deviceB.machineId} is not connected`
    );
  }

  const operationId = crypto.randomUUID();
  const now = new Date();
  const priorEndpointReprovision = clonePlain(tunnel.endpointReprovision);

  const lockedTunnel = await Tunnels.findOneAndUpdate(
    atomicTargetFilter,
    {
      $set: {
        pendingTunnelModification: true,
        endpointReprovision: {
          operationId,
          action: 'reprovision',
          state: 'preparing',
          previousUsePrivateEndpoints: prevUsePrivate,
          targetUsePrivateEndpoints: usePrivateEndpoints,
          requestedBy: user?.username || '',
          startedAt: now,
          updatedAt: now,
          completedAt: null,
          lastError: '',
          deviceA: {
            machineId: tunnel.deviceA.machineId,
            jobId: null,
            status: 'pending',
            error: '',
            updatedAt: now
          },
          deviceB: {
            machineId: tunnel.deviceB.machineId,
            jobId: null,
            status: 'pending',
            error: '',
            updatedAt: now
          }
        }
      }
    },
    { new: true }
  )
    .populate('deviceA', DEVICE_POPULATE_FIELDS)
    .populate('deviceB', DEVICE_POPULATE_FIELDS)
    .populate('org');

  if (!lockedTunnel) {
    throw createHttpError(
      409,
      'Tunnel modification is already in progress or target guard no longer matches'
    );
  }

  return executeSideQueueSequence({
    tunnel: lockedTunnel,
    orgId,
    operationId,
    action: 'reprovision',
    user,
    targetUsePrivateEndpoints: usePrivateEndpoints,
    needA: true,
    needB: true,
    preparingState: 'preparing',
    queuedState: 'queued',
    partialFailState: 'partial_queue_failed',
    priorPendingFlag: false,
    priorEndpointReprovision
  });
}

/**
 * Starts a durable, atomic rollback of a failed/partial-queue or committed reprovision.
 */
async function startRollback ({ tunnelId, orgList, target, user }) {
  if (!tunnelId || !mongoose.Types.ObjectId.isValid(tunnelId)) {
    throw createHttpError(400, 'Invalid tunnel ID');
  }
  const guard = validateTargetGuard(target);

  let tunnel = await loadPopulatedTunnel(tunnelId, orgList);
  if (!tunnel) {
    throw createHttpError(404, 'Tunnel not found or already inactive');
  }

  tunnel = await reconcileOperationFromQueue(tunnel, orgList);

  if (tunnel.peer || !tunnel.deviceA || !tunnel.deviceB) {
    throw createHttpError(400, 'Endpoint rollback is only supported for device-to-device tunnels');
  }
  if (tunnel.isPending) {
    throw createHttpError(400, 'Cannot rollback a pending tunnel');
  }
  if (!matchesTargetGuard(tunnel, guard)) {
    throw createHttpError(
      409,
      'Target guard mismatch: tunnel num, device order, or interface IDs do not match'
    );
  }
  if (tunnel.encryptionMethod === 'psk' && !hasAllPskKeys(tunnel.tunnelKeys)) {
    throw createHttpError(
      400,
      'Tunnel is missing stored PSK keys; refusing to rollback or regenerate keys'
    );
  }

  const { ifcA, ifcB } = findTunnelInterfaces(tunnel);
  if (!ifcA || !ifcB) {
    throw createHttpError(400, 'Tunnel WAN interfaces not found on participating devices');
  }

  const existingOp = tunnel.endpointReprovision;
  if (existingOp && IN_FLIGHT_STATES.has(existingOp.state)) {
    throw createHttpError(
      409,
      `Tunnel endpoint operation is currently in progress (state: "${existingOp.state}")`,
      {
        tunnel: sanitizeTunnelSummary(tunnel),
        endpointReprovision: sanitizeReprovisionState(existingOp)
      }
    );
  }

  const orgId = toIdString(tunnel.org);
  const baseTargetFilter = {
    _id: tunnel._id,
    org: { $in: orgList },
    num: guard.num,
    deviceA: new mongoose.Types.ObjectId(guard.deviceA),
    deviceB: new mongoose.Types.ObjectId(guard.deviceB),
    interfaceA: new mongoose.Types.ObjectId(guard.interfaceA),
    interfaceB: new mongoose.Types.ObjectId(guard.interfaceB),
    isActive: true,
    peer: null,
    isPending: { $ne: true }
  };

  let rollbackTarget;
  let needA = true;
  let needB = true;
  let casFilter;
  let priorPendingFlag;

  if (existingOp && RECOVERABLE_FAILED_STATES.has(existingOp.state)) {
    rollbackTarget = existingOp.previousUsePrivateEndpoints === true;
    // If deviceB was provably never queued during partial_queue_failed, only restore deviceA
    if (
      existingOp.state === 'partial_queue_failed' &&
      existingOp.deviceA?.jobId != null &&
      existingOp.deviceB?.jobId == null &&
      ['enqueue_failed', 'not_queued'].includes(existingOp.deviceB?.status)
    ) {
      needA = true;
      needB = false;
    }
    casFilter = {
      ...baseTargetFilter,
      'endpointReprovision.operationId': existingOp.operationId,
      'endpointReprovision.state': existingOp.state
    };
    priorPendingFlag = true;
  } else if (tunnel.pendingTunnelModification === true) {
    throw createHttpError(409, 'Tunnel modification is already in progress');
  } else {
    const currUsePrivate = tunnel.advancedOptions?.usePrivateEndpoints === true;
    if (!currUsePrivate) {
      return {
        code: 200,
        body: {
          status: 'no_change',
          reprovisioned: false,
          ids: [],
          message: 'Tunnel is already at baseline public endpoint mode',
          tunnel: sanitizeTunnelSummary(tunnel),
          endpointReprovision: sanitizeReprovisionState(existingOp)
        }
      };
    }
    rollbackTarget = false;
    needA = true;
    needB = true;
    casFilter = {
      ...baseTargetFilter,
      pendingTunnelModification: { $ne: true }
    };
    priorPendingFlag = false;
  }

  if (rollbackTarget === true && !getSameReachableLanSubnet(ifcA, ifcB)) {
    throw createHttpError(
      400,
      'Cannot rollback to private endpoints because same-LAN invariants no longer hold'
    );
  }

  if (needA && !connections.isConnected(tunnel.deviceA.machineId)) {
    throw createHttpError(
      409,
      `Device ${tunnel.deviceA.hostname || tunnel.deviceA.machineId} is not connected`
    );
  }
  if (needB && !connections.isConnected(tunnel.deviceB.machineId)) {
    throw createHttpError(
      409,
      `Device ${tunnel.deviceB.hostname || tunnel.deviceB.machineId} is not connected`
    );
  }

  const operationId = crypto.randomUUID();
  const now = new Date();
  const priorEndpointReprovision = clonePlain(existingOp);

  const lockedTunnel = await Tunnels.findOneAndUpdate(
    casFilter,
    {
      $set: {
        pendingTunnelModification: true,
        endpointReprovision: {
          operationId,
          action: 'rollback',
          state: 'rollback_preparing',
          previousUsePrivateEndpoints: rollbackTarget,
          targetUsePrivateEndpoints: rollbackTarget,
          requestedBy: user?.username || '',
          startedAt: now,
          updatedAt: now,
          completedAt: null,
          lastError: '',
          deviceA: {
            machineId: tunnel.deviceA.machineId,
            jobId: null,
            status: needA ? 'pending' : 'not_required',
            error: '',
            updatedAt: now
          },
          deviceB: {
            machineId: tunnel.deviceB.machineId,
            jobId: null,
            status: needB ? 'pending' : 'not_required',
            error: '',
            updatedAt: now
          }
        }
      }
    },
    { new: true }
  )
    .populate('deviceA', DEVICE_POPULATE_FIELDS)
    .populate('deviceB', DEVICE_POPULATE_FIELDS)
    .populate('org');

  if (!lockedTunnel) {
    throw createHttpError(
      409,
      'Rollback conflict: tunnel state changed concurrently or target guard no longer matches'
    );
  }

  return executeSideQueueSequence({
    tunnel: lockedTunnel,
    orgId,
    operationId,
    action: 'rollback',
    user,
    targetUsePrivateEndpoints: rollbackTarget,
    needA,
    needB,
    preparingState: 'rollback_preparing',
    queuedState: 'rollback_queued',
    partialFailState: 'rollback_failed',
    priorPendingFlag,
    priorEndpointReprovision
  });
}

/**
 * Pure readback of durable state + live Kue job status + live websocket connectivity.
 * Never mutates DB or exposes PSK keys.
 */
async function getReprovisionStatus ({ tunnelId, orgList }) {
  if (!tunnelId || !mongoose.Types.ObjectId.isValid(tunnelId)) {
    throw createHttpError(400, 'Invalid tunnel ID');
  }

  const tunnel = await Tunnels.findOne({
    _id: new mongoose.Types.ObjectId(tunnelId),
    org: { $in: orgList }
  })
    .select('-tunnelKeys')
    .populate('deviceA', '_id machineId name hostname')
    .populate('deviceB', '_id machineId name hostname');

  if (!tunnel) {
    throw createHttpError(404, 'Tunnel not found');
  }

  const op = sanitizeReprovisionState(tunnel.endpointReprovision);
  const machineA = tunnel.deviceA?.machineId || op?.deviceA?.machineId || '';
  const machineB = tunnel.deviceB?.machineId || op?.deviceB?.machineId || '';
  const connectedA = machineA ? connections.isConnected(machineA) : false;
  const connectedB = machineB ? connections.isConnected(machineB) : false;

  const [queueA, queueB] = await Promise.all([
    readQueueJobSummary(op?.deviceA?.jobId),
    readQueueJobSummary(op?.deviceB?.jobId)
  ]);

  const queueFailedA = op?.deviceA?.status === 'queued' &&
    ['failed', 'missing'].includes(queueA.state);
  const queueFailedB = op?.deviceB?.status === 'queued' &&
    ['failed', 'missing'].includes(queueB.state);

  const rollbackRequired = Boolean(
    op && (RECOVERABLE_FAILED_STATES.has(op.state) || queueFailedA || queueFailedB)
  );
  const inFlight = Boolean(
    op && IN_FLIGHT_STATES.has(op.state) && !rollbackRequired
  );
  const converged = Boolean(
    !tunnel.pendingTunnelModification &&
    (!op || TERMINAL_STATES.has(op.state))
  );

  return {
    code: 200,
    body: {
      tunnel: sanitizeTunnelSummary(tunnel),
      endpointReprovision: op,
      readback: {
        deviceA: {
          machineId: machineA,
          connected: connectedA,
          dbStatus: op?.deviceA?.status || null,
          queueJobState: queueA.state,
          jobId: op?.deviceA?.jobId || null
        },
        deviceB: {
          machineId: machineB,
          connected: connectedB,
          dbStatus: op?.deviceB?.status || null,
          queueJobState: queueB.state,
          jobId: op?.deviceB?.jobId || null
        },
        inFlight,
        rollbackRequired,
        converged,
        deviceDisconnected: Boolean(!connectedA || (machineB && !connectedB))
      }
    }
  };
}

module.exports = {
  DISPATCHER_METHOD,
  startReprovision,
  startRollback,
  getReprovisionStatus,
  reconcileOperationFromQueue,
  complete,
  error,
  remove,
  validateTargetGuard,
  sanitizeTunnelSummary,
  sanitizeReprovisionState
};
