// flexiWAN SD-WAN software - flexiEdge, flexiManage.
// For more information go to https://flexiwan.com
// Copyright (C) 2026  flexiWAN Ltd.

const crypto = require('crypto');
const mongoose = require('mongoose');
const configs = require('../configs')();
const Tunnels = require('../models/tunnels');
const getConnections = () => require('../websocket/Connections')();
const deviceQueues = require('../utils/deviceQueue')(
  configs.get('kuePrefix'),
  configs.get('redisUrl')
);
const logger = require('../logging/logging')({ module: module.filename, type: 'job' });
const {
  ACTIVE_REPROVISION_STATES,
  prepareTunnelAddJob,
  prepareTunnelRemoveJob
} = require('./tunnels');
const {
  getSameReachableLanSubnet,
  shouldUsePrivateTunnelIps
} = require('./tunnelEndpointSelection');
const cutoverGuard = require('../broker/cutoverGuard');

const DISPATCHER_METHOD = 'tunnelEndpointReprovision';

const outboxRuntime = {
  outboxStore: null,
  configs: null,
  queue: null
};

function configureOutboxRuntime ({
  outboxStore = null,
  configs: configsOverride = null,
  queue = null
} = {}) {
  outboxRuntime.outboxStore = outboxStore;
  outboxRuntime.configs = configsOverride;
  outboxRuntime.queue = queue;
}

function resetOutboxRuntime () {
  outboxRuntime.outboxStore = null;
  outboxRuntime.configs = null;
  outboxRuntime.queue = null;
}

function isDurableOutboxEnabled (configsObj = outboxRuntime.configs || configs) {
  if (!configsObj || typeof configsObj.get !== 'function') return false;
  return (
    configsObj.get('brokerPreDispatchFenceEnabled', 'boolean') === true &&
    configsObj.get('brokerOutboxRelayEnabled', 'boolean') === true
  );
}

function getOutboxStore () {
  if (outboxRuntime.outboxStore) return outboxRuntime.outboxStore;
  const preDispatchFence = require('../broker/preDispatchFence');
  if (typeof preDispatchFence.getOutboxStore === 'function') {
    return preDispatchFence.getOutboxStore();
  }
  return require('../models/deviceDispatchOutbox');
}

function getDispatchOutbox () {
  return require('../broker/dispatchOutbox');
}

function getActiveQueue () {
  return outboxRuntime.queue || deviceQueues;
}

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

const SIDE_FAILURE_STATUSES = [
  'failed',
  'removed',
  'enqueue_failed',
  'enqueue_uncertain'
];

const FENCED_TERMINAL_OUTCOMES = new Set([
  'completed',
  'failed',
  'ambiguous'
]);

const ALLOWED_NON_TERMINAL_STATES_BY_ACTION = Object.freeze({
  reprovision: new Set(['preparing', 'queued', 'partial_queue_failed', 'failed']),
  rollback: new Set(['rollback_preparing', 'rollback_queued', 'rollback_failed'])
});

const MAX_REDUCER_CAS_ATTEMPTS = 5;

const COMPLETION_PROJECTION_STATUSES = Object.freeze({
  APPLIED: 'applied',
  ALREADY_CONVERGED: 'already-converged',
  REJECTED: 'rejected'
});

function buildCompletionResult (status, {
  reason = null,
  retryable = status === COMPLETION_PROJECTION_STATUSES.REJECTED,
  tunnel = null
} = {}) {
  const isApplied = status === COMPLETION_PROJECTION_STATUSES.APPLIED;
  const isAlreadyConverged = status === COMPLETION_PROJECTION_STATUSES.ALREADY_CONVERGED;
  return {
    status,
    applied: isApplied || isAlreadyConverged,
    alreadyConverged: isAlreadyConverged,
    rejected: status === COMPLETION_PROJECTION_STATUSES.REJECTED,
    retryable: Boolean(retryable),
    reason,
    tunnel
  };
}

function isProvenCompletionProjection (result) {
  return Boolean(
    result &&
    typeof result === 'object' &&
    (
      result.status === COMPLETION_PROJECTION_STATUSES.APPLIED ||
      result.status === COMPLETION_PROJECTION_STATUSES.ALREADY_CONVERGED
    )
  );
}

const PREPARING_LEASE_MS = 60000;
const LEASE_RENEW_INTERVAL_MS = 15000;

const PEM_BLOCK_PATTERN =
  /-----BEGIN [A-Z0-9 ]+-----[\s\S]*?-----END [A-Z0-9 ]+-----|-----BEGIN [A-Z0-9 ]+-----/gi;
const JWT_PATTERN = /eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g;
const HEX_SECRET_PATTERN = /[0-9a-f]{32,}/gi;

function sanitizeCallbackErrorMessage (message) {
  if (message === null || message === undefined) return '';
  return String(message)
    .replace(PEM_BLOCK_PATTERN, '[REDACTED]')
    .replace(JWT_PATTERN, '[REDACTED]')
    .replace(HEX_SECRET_PATTERN, '[REDACTED]');
}

const OUTBOX_RECORD_ID_PATTERN = /^[a-fA-F0-9]{24}$/;

function isValidGeneration (value) {
  return Number.isInteger(value) && value >= 0;
}

function isValidRevision (value) {
  return Number.isInteger(value) && value >= 1;
}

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

function getTunnelGeneration (tunnel) {
  return isValidGeneration(tunnel?.lifecycleGeneration) ? tunnel.lifecycleGeneration : 0;
}

function getAuthoritativeTunnelGeneration (tunnel) {
  if (!tunnel || tunnel.lifecycleGeneration === undefined || tunnel.lifecycleGeneration === null) {
    return 0;
  }
  return isValidGeneration(tunnel.lifecycleGeneration) ? tunnel.lifecycleGeneration : null;
}

function getTunnelDispatchRevision (tunnel) {
  if (!tunnel || tunnel.dispatchRevision === undefined || tunnel.dispatchRevision === null) {
    return 0;
  }
  return isValidGeneration(tunnel.dispatchRevision) ? tunnel.dispatchRevision : null;
}

function withDispatchRevisionMatch (filter, dispatchRevision) {
  return withFieldGenerationMatch(filter, 'dispatchRevision', dispatchRevision);
}

function withLegacyNonFencedFilter (filter) {
  const nonFencedCondition = {
    $or: [
      { 'endpointReprovision.revision': null },
      { 'endpointReprovision.revision': { $exists: false } }
    ]
  };
  const existingAnd = Array.isArray(filter.$and) ? filter.$and : [];
  return { ...filter, $and: [...existingAnd, nonFencedCondition] };
}

function getOpGeneration (op) {
  if (!op || op.tunnelGeneration === undefined || op.tunnelGeneration === null) {
    return 0;
  }
  return isValidGeneration(op.tunnelGeneration) ? op.tunnelGeneration : null;
}

function withFieldGenerationMatch (filter, fieldPath, generation) {
  if (generation === 0) {
    const genCondition = {
      $or: [
        { [fieldPath]: 0 },
        { [fieldPath]: { $exists: false } },
        { [fieldPath]: null }
      ]
    };
    const existingAnd = Array.isArray(filter.$and) ? filter.$and : [];
    return { ...filter, $and: [...existingAnd, genCondition] };
  }
  return { ...filter, [fieldPath]: generation };
}

function withGenerationMatch (filter, generation) {
  return withFieldGenerationMatch(filter, 'lifecycleGeneration', generation);
}

function withOperationGenerationMatch (filter, generation, requireMissingOpGen = false) {
  let next = withFieldGenerationMatch(filter, 'lifecycleGeneration', generation);
  if (requireMissingOpGen) {
    const missingOpGen = {
      $or: [
        { 'endpointReprovision.tunnelGeneration': { $exists: false } },
        { 'endpointReprovision.tunnelGeneration': null }
      ]
    };
    const existingAnd = Array.isArray(next.$and) ? next.$and : [];
    return { ...next, $and: [...existingAnd, missingOpGen] };
  }
  next = withFieldGenerationMatch(next, 'endpointReprovision.tunnelGeneration', generation);
  return next;
}

function isPreparingLeaseExpired (op, nowMs = Date.now()) {
  if (!op || !['preparing', 'rollback_preparing'].includes(op.state)) {
    return false;
  }
  if (op.leaseExpiresAt != null) {
    const expMs = new Date(op.leaseExpiresAt).getTime();
    return Number.isFinite(expMs) && nowMs >= expMs;
  }
  const updatedMs = op.updatedAt ? new Date(op.updatedAt).getTime() : 0;
  return updatedMs > 0 && nowMs - updatedMs >= PREPARING_LEASE_MS;
}

function withExpiredPreparingLeaseFilter (filter, now) {
  const legacyCutoff = new Date(now.getTime() - PREPARING_LEASE_MS);
  const leaseCondition = {
    $or: [
      { 'endpointReprovision.leaseExpiresAt': { $lte: now } },
      {
        'endpointReprovision.leaseExpiresAt': null,
        'endpointReprovision.updatedAt': { $lte: legacyCutoff }
      },
      {
        'endpointReprovision.leaseExpiresAt': { $exists: false },
        'endpointReprovision.updatedAt': { $lte: legacyCutoff }
      }
    ]
  };
  const existingAnd = Array.isArray(filter.$and) ? filter.$and : [];
  return { ...filter, $and: [...existingAnd, leaseCondition] };
}

function withActivePreparingLeaseFilter (filter, now) {
  const leaseCondition = {
    'endpointReprovision.leaseExpiresAt': { $gt: now }
  };
  const existingAnd = Array.isArray(filter.$and) ? filter.$and : [];
  return { ...filter, $and: [...existingAnd, leaseCondition] };
}

async function assertAndRenewPreparingLease ({
  opBaseFilter,
  preparingState,
  side,
  otherSide = null
}) {
  const now = new Date();
  const nextLease = new Date(now.getTime() + PREPARING_LEASE_MS);
  const filter = {
    ...opBaseFilter,
    'endpointReprovision.state': preparingState,
    [`endpointReprovision.${side}.status`]: 'pending'
  };
  if (otherSide) {
    filter[`endpointReprovision.${otherSide}.status`] = { $nin: SIDE_FAILURE_STATUSES };
  }
  const res = await Tunnels.updateOne(
    withActivePreparingLeaseFilter(filter, now),
    {
      $set: {
        'endpointReprovision.leaseExpiresAt': nextLease,
        'endpointReprovision.updatedAt': now
      }
    }
  );
  return Boolean(res && res.matchedCount > 0);
}

function scrubTaskPayload (tasks) {
  if (!Array.isArray(tasks)) return [];
  return tasks.map(t => ({
    entity: t?.entity || 'agent',
    message: t?.message || 'redacted',
    redacted: true
  }));
}

async function scrubQueueJobSecrets (jobId) {
  if (!jobId) return;
  try {
    const job = await deviceQueues.getJobById(jobId, true);
    if (!job || !job.data?.message?.tasks) return;
    const scrubbedData = {
      ...job.data,
      message: {
        ...job.data.message,
        tasks: scrubTaskPayload(job.data.message.tasks)
      }
    };
    job.data = scrubbedData;
    if (typeof job.set === 'function') {
      await new Promise((resolve) => {
        job.set('data', JSON.stringify(scrubbedData), () => resolve());
      });
    }
  } catch (err) {
    logger.warn('Failed to scrub queue job task secrets', {
      params: { jobId: String(jobId), error: err.message }
    });
  }
}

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

function sanitizeOutcomeReceipt (receipt) {
  if (!receipt || typeof receipt !== 'object') return null;
  const plain = toPlain(receipt);
  return {
    deliveryId: plain.deliveryId || '',
    outboxRecordId: plain.outboxRecordId != null ? String(plain.outboxRecordId) : null,
    operationId: plain.operationId || '',
    dispatchRevision: isValidRevision(plain.dispatchRevision) ? plain.dispatchRevision : null,
    lifecycleGeneration: isValidGeneration(plain.lifecycleGeneration)
      ? plain.lifecycleGeneration
      : 0,
    action: plain.action || '',
    side: plain.side || '',
    machineId: plain.machineId || '',
    outcome: plain.outcome || '',
    recordedAt: plain.recordedAt || null
  };
}

function sanitizeSideState (side) {
  if (!side || typeof side !== 'object') return null;
  const plain = toPlain(side);
  return {
    machineId: plain.machineId || '',
    jobId: plain.jobId != null ? String(plain.jobId) : null,
    status: plain.status || 'pending',
    error: plain.error || '',
    updatedAt: plain.updatedAt || null,
    ...(plain.outcomeReceipt
      ? { outcomeReceipt: sanitizeOutcomeReceipt(plain.outcomeReceipt) }
      : {})
  };
}

function sanitizeReprovisionState (op) {
  if (!op || typeof op !== 'object') return null;
  const plain = toPlain(op);
  return {
    operationId: plain.operationId || '',
    tunnelGeneration: isValidGeneration(plain.tunnelGeneration) ? plain.tunnelGeneration : 0,
    ...(isValidRevision(plain.revision) ? { revision: plain.revision } : {}),
    action: plain.action || '',
    state: plain.state || '',
    previousUsePrivateEndpoints: plain.previousUsePrivateEndpoints === true,
    targetUsePrivateEndpoints: plain.targetUsePrivateEndpoints === true,
    requestedBy: plain.requestedBy || '',
    startedAt: plain.startedAt || null,
    updatedAt: plain.updatedAt || null,
    leaseExpiresAt: plain.leaseExpiresAt || null,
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
    lifecycleGeneration: getTunnelGeneration(plain),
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

async function tryCommitOperation (
  tunnelDoc,
  operationId,
  expectedState,
  { expectedRevision = null } = {}
) {
  if (expectedState !== 'queued' && expectedState !== 'rollback_queued') {
    return tunnelDoc;
  }
  const op = tunnelDoc?.endpointReprovision;
  if (!tunnelDoc || tunnelDoc.isActive !== true ||
      !op || op.operationId !== operationId || op.state !== expectedState) {
    return tunnelDoc;
  }

  const tunnelGeneration = getOpGeneration(op);
  if (!isValidGeneration(tunnelGeneration) ||
      getTunnelGeneration(tunnelDoc) !== tunnelGeneration) {
    return tunnelDoc;
  }

  const commitRevision = expectedRevision !== null ? expectedRevision : op.revision;
  const enforceRevision = isValidRevision(commitRevision);
  if (expectedRevision !== null && !enforceRevision) {
    return tunnelDoc;
  }
  if (enforceRevision) {
    if (getTunnelDispatchRevision(tunnelDoc) !== commitRevision ||
        op.revision !== commitRevision) {
      return tunnelDoc;
    }
  }

  const isRollback = expectedState === 'rollback_queued';
  if (!isSideSatisfied(op.deviceA, isRollback) || !isSideSatisfied(op.deviceB, isRollback)) {
    return tunnelDoc;
  }

  let fencedSideGuards = {};
  if (enforceRevision) {
    const tunnelIdStr = toIdString(tunnelDoc._id);
    const checkA = inspectFencedSideSatisfaction({
      sideInfo: op.deviceA,
      sideName: 'deviceA',
      tunnelId: tunnelIdStr,
      operationId,
      dispatchRevision: commitRevision,
      lifecycleGeneration: tunnelGeneration,
      action: op.action,
      isRollback
    });
    const checkB = inspectFencedSideSatisfaction({
      sideInfo: op.deviceB,
      sideName: 'deviceB',
      tunnelId: tunnelIdStr,
      operationId,
      dispatchRevision: commitRevision,
      lifecycleGeneration: tunnelGeneration,
      action: op.action,
      isRollback
    });
    if (!checkA.satisfied || checkA.inconsistent || !checkB.satisfied || checkB.inconsistent) {
      return tunnelDoc;
    }
    fencedSideGuards = { ...checkA.filterGuard, ...checkB.filterGuard };
  }

  const now = new Date();
  const committedUsePrivate = op.targetUsePrivateEndpoints === true;
  const terminalState = isRollback ? 'rolled_back' : 'completed';
  const sideCondition = isRollback ? { $in: ['completed', 'not_required'] } : 'completed';

  let commitFilter = withOperationGenerationMatch({
    _id: tunnelDoc._id,
    org: toIdString(tunnelDoc.org),
    isActive: true,
    'endpointReprovision.operationId': operationId,
    'endpointReprovision.state': expectedState,
    'endpointReprovision.deviceA.status': sideCondition,
    'endpointReprovision.deviceB.status': sideCondition
  }, tunnelGeneration);
  if (enforceRevision) {
    commitFilter = withDispatchRevisionMatch({
      ...commitFilter,
      'endpointReprovision.revision': commitRevision,
      'endpointReprovision.action': op.action,
      ...fencedSideGuards
    }, commitRevision);
  } else {
    commitFilter = withLegacyNonFencedFilter(commitFilter);
  }

  const committed = await Tunnels.findOneAndUpdate(
    commitFilter,
    {
      $set: {
        ...buildAdvancedOptionsUpdate(tunnelDoc, committedUsePrivate),
        lifecycleGeneration: tunnelGeneration,
        pendingTunnelModification: false,
        pendingTunnelModificationToken: null,
        'endpointReprovision.tunnelGeneration': tunnelGeneration,
        'endpointReprovision.state': terminalState,
        'endpointReprovision.leaseExpiresAt': null,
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
        tunnelGeneration,
        ...(enforceRevision ? { revision: commitRevision } : {}),
        state: terminalState,
        usePrivateEndpoints: committedUsePrivate
      }
    });
    return committed;
  }

  return tunnelDoc;
}

async function markSideFailed ({
  tunnelId,
  orgId,
  operationId,
  tunnelGeneration,
  requireMissingOpGen = false,
  jobId = null,
  side,
  status,
  errorMessage,
  revision = null,
  fencedOutbox = false
}) {
  if (!tunnelId || !orgId || !operationId || !isValidGeneration(tunnelGeneration) ||
      !['deviceA', 'deviceB'].includes(side)) {
    return null;
  }
  if (fencedOutbox) {
    logger.warn(
      'Rejected legacy markSideFailed for fenced tunnel operation; ' +
      'authoritative outbox receipt required',
      {
        params: {
          tunnelId,
          operationId,
          side,
          revision
        }
      }
    );
    return null;
  }

  const now = new Date();
  const jobIdStr = jobId != null ? String(jobId) : null;
  const safeErrorMessage = errorMessage || 'Job failed';

  const sideFilter = withLegacyNonFencedFilter(withOperationGenerationMatch({
    _id: new mongoose.Types.ObjectId(tunnelId),
    org: orgId,
    isActive: true,
    'endpointReprovision.operationId': operationId,
    'endpointReprovision.state': { $nin: Array.from(TERMINAL_STATES) },
    [`endpointReprovision.${side}.status`]: { $ne: 'completed' }
  }, tunnelGeneration, requireMissingOpGen));
  if (jobIdStr != null) {
    sideFilter.$or = [
      { [`endpointReprovision.${side}.jobId`]: jobIdStr },
      { [`endpointReprovision.${side}.jobId`]: null }
    ];
  }

  const sideSet = {
    [`endpointReprovision.${side}.status`]: status,
    [`endpointReprovision.${side}.error`]: safeErrorMessage,
    [`endpointReprovision.${side}.updatedAt`]: now,
    'endpointReprovision.lastError': safeErrorMessage,
    'endpointReprovision.updatedAt': now
  };
  if (!requireMissingOpGen) {
    sideSet.lifecycleGeneration = tunnelGeneration;
    sideSet['endpointReprovision.tunnelGeneration'] = tunnelGeneration;
  }
  if (jobIdStr != null) {
    sideSet[`endpointReprovision.${side}.jobId`] = jobIdStr;
  }

  const updated = await Tunnels.findOneAndUpdate(
    sideFilter,
    { $set: sideSet },
    { new: true }
  );

  if (!updated || !updated.endpointReprovision) return null;

  const curState = updated.endpointReprovision.state;
  let nextState = curState;
  let allowedFailFromStates = null;
  if (curState === 'queued' || curState === 'preparing') {
    nextState = 'failed';
    allowedFailFromStates = ['preparing', 'queued'];
  } else if (curState === 'rollback_queued' || curState === 'rollback_preparing') {
    nextState = 'rollback_failed';
    allowedFailFromStates = ['rollback_preparing', 'rollback_queued'];
  }

  if (nextState !== curState) {
    const failStateFilter = withLegacyNonFencedFilter(withOperationGenerationMatch({
      _id: updated._id,
      org: orgId,
      isActive: true,
      'endpointReprovision.operationId': operationId,
      'endpointReprovision.state': { $in: allowedFailFromStates }
    }, tunnelGeneration));
    const failedDoc = await Tunnels.findOneAndUpdate(
      failStateFilter,
      {
        $set: {
          'endpointReprovision.state': nextState,
          'endpointReprovision.leaseExpiresAt': null,
          'endpointReprovision.updatedAt': new Date()
        }
      },
      { new: true }
    );
    return failedDoc || updated;
  }

  return updated;
}

function resolveCallbackGeneration (payload) {
  if (payload.tunnelGeneration === undefined || payload.tunnelGeneration === null) {
    return { tunnelGeneration: 0, requireMissingOpGen: true };
  }
  if (!isValidGeneration(payload.tunnelGeneration)) {
    return null;
  }
  return { tunnelGeneration: payload.tunnelGeneration, requireMissingOpGen: false };
}

/**
 * Dispatcher complete callback for tunnelEndpointReprovision jobs.
 * Never logs or handles key material.
 */
const complete = async (jobId, data) => {
  const payload = data && !data.operationId && data.data ? data.data : data;
  const fencedOutbox = Boolean(payload && payload.fencedOutbox === true);
  const throwOnError = Boolean(payload && payload.throwOnError === true);
  const genInfo = payload ? resolveCallbackGeneration(payload) : null;
  if (!payload || !payload.tunnelId || !payload.org || !payload.operationId ||
      !genInfo || !['deviceA', 'deviceB'].includes(payload.side)) {
    logger.warn('Tunnel endpoint reprovision complete callback received invalid payload', {
      params: { jobId: jobId != null ? String(jobId) : null }
    });
    return null;
  }
  if (fencedOutbox) {
    logger.warn(
      'Rejected legacy complete callback for fenced tunnel operation; ' +
      'authoritative outbox receipt required',
      {
        params: {
          jobId: jobId != null ? String(jobId) : null,
          operationId: payload.operationId,
          side: payload.side
        }
      }
    );
    return null;
  }

  const { tunnelId, org, operationId, side } = payload;
  const { tunnelGeneration, requireMissingOpGen } = genInfo;
  const now = new Date();
  const jobIdStr = jobId != null ? String(jobId) : null;

  try {
    const completeFilter = withLegacyNonFencedFilter(withOperationGenerationMatch({
      _id: new mongoose.Types.ObjectId(tunnelId),
      org,
      isActive: true,
      'endpointReprovision.operationId': operationId,
      'endpointReprovision.state': { $nin: Array.from(TERMINAL_STATES) },
      [`endpointReprovision.${side}.status`]: { $nin: ['failed', 'removed'] }
    }, tunnelGeneration, requireMissingOpGen));
    completeFilter.$or = [
      { [`endpointReprovision.${side}.jobId`]: jobIdStr },
      { [`endpointReprovision.${side}.jobId`]: null }
    ];

    const completeSet = {
      [`endpointReprovision.${side}.status`]: 'completed',
      [`endpointReprovision.${side}.error`]: '',
      [`endpointReprovision.${side}.updatedAt`]: now,
      [`endpointReprovision.${side}.jobId`]: jobIdStr,
      'endpointReprovision.updatedAt': now
    };
    if (!requireMissingOpGen) {
      completeSet.lifecycleGeneration = tunnelGeneration;
      completeSet['endpointReprovision.tunnelGeneration'] = tunnelGeneration;
    }

    const updated = await Tunnels.findOneAndUpdate(
      completeFilter,
      {
        $set: completeSet
      },
      { new: true }
    );

    if (!updated || !updated.endpointReprovision) {
      return null;
    }

    const opState = updated.endpointReprovision.state;
    const result = (opState === 'queued' || opState === 'rollback_queued')
      ? await tryCommitOperation(updated, operationId, opState)
      : updated;

    return result;
  } catch (err) {
    logger.error('Tunnel endpoint reprovision complete callback failed', {
      params: {
        tunnelId,
        org,
        operationId,
        tunnelGeneration,
        side,
        jobId: jobIdStr,
        error: sanitizeCallbackErrorMessage(err.message)
      }
    });
    if (throwOnError) {
      throw err;
    }
    return null;
  } finally {
    await scrubQueueJobSecrets(jobIdStr);
  }
};

function buildFencedDeliveryId ({
  outboxRecordId,
  tunnelId,
  operationId,
  dispatchRevision,
  lifecycleGeneration,
  side,
  machineId,
  action
}) {
  const normalizedOutboxId = normalizeOutboxRecordId(outboxRecordId);
  if (!normalizedOutboxId) {
    throw new Error('Valid immutable outboxRecordId is required to build fenced deliveryId');
  }
  return (
    `outbox:v1:tunnel:${normalizedOutboxId}:${tunnelId}:${operationId}:${dispatchRevision}:` +
    `${lifecycleGeneration}:${side}:${machineId}:${action}`
  );
}

function buildFencedOutcomeReceipt ({
  outboxRecordId,
  tunnelId,
  operationId,
  dispatchRevision,
  lifecycleGeneration,
  action,
  side,
  machineId,
  outcome,
  recordedAt = new Date()
}) {
  const normalizedOutboxId = normalizeOutboxRecordId(outboxRecordId);
  if (!normalizedOutboxId) {
    throw new Error('Valid immutable outboxRecordId is required to build fenced outcomeReceipt');
  }
  return {
    deliveryId: buildFencedDeliveryId({
      outboxRecordId: normalizedOutboxId,
      tunnelId,
      operationId,
      dispatchRevision,
      lifecycleGeneration,
      side,
      machineId,
      action
    }),
    outboxRecordId: normalizedOutboxId,
    operationId,
    dispatchRevision,
    lifecycleGeneration,
    action,
    side,
    machineId,
    outcome,
    recordedAt
  };
}

function classifyExistingOutcomeReceipt (existingReceipt, incomingReceipt) {
  const existing = toPlain(existingReceipt);
  if (!existing || typeof existing !== 'object') {
    return { match: false, reason: 'missing_existing_receipt' };
  }
  const existingOutboxId = normalizeOutboxRecordId(existing.outboxRecordId);
  const incomingOutboxId = normalizeOutboxRecordId(incomingReceipt.outboxRecordId);

  if (existing.outcome !== incomingReceipt.outcome) {
    return { match: false, reason: 'conflicting_outcome_receipt' };
  }
  if (
    !existingOutboxId ||
    !incomingOutboxId ||
    existing.deliveryId !== incomingReceipt.deliveryId ||
    existingOutboxId !== incomingOutboxId ||
    existing.operationId !== incomingReceipt.operationId ||
    existing.dispatchRevision !== incomingReceipt.dispatchRevision ||
    existing.lifecycleGeneration !== incomingReceipt.lifecycleGeneration ||
    existing.action !== incomingReceipt.action ||
    existing.side !== incomingReceipt.side ||
    existing.machineId !== incomingReceipt.machineId
  ) {
    return { match: false, reason: 'conflicting_delivery_receipt' };
  }
  return { match: true, reason: 'exact_receipt_already_recorded' };
}

function inspectFencedSideSatisfaction ({
  sideInfo,
  sideName,
  tunnelId,
  operationId,
  dispatchRevision,
  lifecycleGeneration,
  action,
  isRollback
}) {
  if (!sideInfo || typeof sideInfo !== 'object') {
    return { satisfied: false, inconsistent: false, filterGuard: {} };
  }
  if (sideInfo.status === 'completed') {
    const receipt = toPlain(sideInfo.outcomeReceipt);
    const receiptOutboxId = normalizeOutboxRecordId(receipt && receipt.outboxRecordId);
    if (
      !receipt ||
      typeof receipt !== 'object' ||
      !receiptOutboxId ||
      typeof sideInfo.machineId !== 'string' ||
      !sideInfo.machineId.trim()
    ) {
      return { satisfied: false, inconsistent: true, filterGuard: {} };
    }
    const expectedDeliveryId = buildFencedDeliveryId({
      outboxRecordId: receiptOutboxId,
      tunnelId,
      operationId,
      dispatchRevision,
      lifecycleGeneration,
      side: sideName,
      machineId: sideInfo.machineId,
      action
    });
    const receiptValid =
      receipt.outcome === 'completed' &&
      receipt.outboxRecordId === receiptOutboxId &&
      receipt.deliveryId === expectedDeliveryId &&
      receipt.operationId === operationId &&
      receipt.dispatchRevision === dispatchRevision &&
      receipt.lifecycleGeneration === lifecycleGeneration &&
      receipt.action === action &&
      receipt.side === sideName &&
      receipt.machineId === sideInfo.machineId;
    if (!receiptValid) {
      return { satisfied: false, inconsistent: true, filterGuard: {} };
    }
    return {
      satisfied: true,
      inconsistent: false,
      filterGuard: {
        [`endpointReprovision.${sideName}.machineId`]: sideInfo.machineId,
        [`endpointReprovision.${sideName}.status`]: 'completed',
        [`endpointReprovision.${sideName}.outcomeReceipt.outboxRecordId`]: receiptOutboxId,
        [`endpointReprovision.${sideName}.outcomeReceipt.deliveryId`]: expectedDeliveryId,
        [`endpointReprovision.${sideName}.outcomeReceipt.outcome`]: 'completed'
      }
    };
  }
  if (isRollback && sideInfo.status === 'not_required') {
    if (sideInfo.outcomeReceipt != null) {
      return { satisfied: false, inconsistent: true, filterGuard: {} };
    }
    return {
      satisfied: true,
      inconsistent: false,
      filterGuard: {
        [`endpointReprovision.${sideName}.status`]: 'not_required',
        [`endpointReprovision.${sideName}.outcomeReceipt`]: null
      }
    };
  }
  return { satisfied: false, inconsistent: false, filterGuard: {} };
}

function resolveFencedOutcomeError (outcome, errorMessage, requiresSyncBarrier) {
  if (outcome === 'completed') return '';
  const sanitized = sanitizeCallbackErrorMessage(errorMessage);
  if (outcome === 'ambiguous') {
    if (sanitized) {
      return /ambiguous|sync barrier/i.test(sanitized)
        ? sanitized
        : `Ambiguous dispatch outcome (sync barrier required): ${sanitized}`;
    }
    return requiresSyncBarrier
      ? 'Ambiguous dispatch outcome; sync barrier required'
      : 'Ambiguous dispatch outcome';
  }
  return sanitized || 'Fenced device reprovision job failed';
}

/**
 * Authoritative tunnel-document per-side immutable outcome receipt and single-document
 * CAS reducer for fenced reprovision and rollback completion.
 *
 * Writes the per-side immutable outcomeReceipt, side status/error, aggregate operation state,
 * and (when both sides are satisfied in a committable state) preference commit + pending lock
 * release atomically in ONE single-document MongoDB findOneAndUpdate CAS.
 *
 * Stale/duplicate handlers classify strictly by exact immutable receipt; conflicting decisions
 * (outcome or delivery identity mismatch) fail closed with retryable: false.
 */
async function reduceFencedTunnelOutcome ({
  tunnelId,
  orgId,
  operationId,
  dispatchRevision,
  lifecycleGeneration,
  action,
  side,
  machineId,
  outcome,
  outboxRecordId = null,
  jobId = null,
  errorMessage = '',
  requiresSyncBarrier = false
}) {
  const normalizedOutboxRecordId = normalizeOutboxRecordId(outboxRecordId);
  if (!normalizedOutboxRecordId) {
    return buildCompletionResult(COMPLETION_PROJECTION_STATUSES.REJECTED, {
      reason: 'missing_or_invalid_outbox_record_id',
      retryable: false
    });
  }

  const tunnelObjectId = new mongoose.Types.ObjectId(tunnelId);
  const otherSide = side === 'deviceA' ? 'deviceB' : 'deviceA';
  const isRollback = action === 'rollback';
  const expectedPreparingState = isRollback ? 'rollback_preparing' : 'preparing';
  const expectedQueuedState = isRollback ? 'rollback_queued' : 'queued';
  const expectedFailedState = isRollback ? 'rollback_failed' : 'failed';
  const expectedTerminalState = isRollback ? 'rolled_back' : 'completed';
  const allowedStates = ALLOWED_NON_TERMINAL_STATES_BY_ACTION[action];
  const jobIdStr = jobId != null ? String(jobId) : null;
  const resolvedError = resolveFencedOutcomeError(outcome, errorMessage, requiresSyncBarrier);

  for (let attempt = 0; attempt < MAX_REDUCER_CAS_ATTEMPTS; attempt++) {
    const doc = await Tunnels.findOne({
      _id: tunnelObjectId,
      org: orgId
    });
    if (!doc) {
      return buildCompletionResult(COMPLETION_PROJECTION_STATUSES.REJECTED, {
        reason: 'tunnel_not_found',
        retryable: false
      });
    }
    if (doc.isActive !== true || !doc.endpointReprovision) {
      return buildCompletionResult(COMPLETION_PROJECTION_STATUSES.REJECTED, {
        reason: 'tunnel_inactive_or_missing_operation',
        retryable: false
      });
    }

    const op = doc.endpointReprovision;
    if (op.operationId !== operationId) {
      return buildCompletionResult(COMPLETION_PROJECTION_STATUSES.REJECTED, {
        reason: 'tunnel_operation_mismatch',
        retryable: false
      });
    }
    const authGen = getAuthoritativeTunnelGeneration(doc);
    const opGen = getOpGeneration(op);
    if (authGen !== lifecycleGeneration || opGen !== lifecycleGeneration) {
      return buildCompletionResult(COMPLETION_PROJECTION_STATUSES.REJECTED, {
        reason: 'tunnel_generation_mismatch',
        retryable: false
      });
    }
    if (getTunnelDispatchRevision(doc) !== dispatchRevision || op.revision !== dispatchRevision) {
      return buildCompletionResult(COMPLETION_PROJECTION_STATUSES.REJECTED, {
        reason: 'tunnel_revision_mismatch',
        retryable: false
      });
    }
    if (op.action !== action) {
      return buildCompletionResult(COMPLETION_PROJECTION_STATUSES.REJECTED, {
        reason: 'tunnel_action_mismatch',
        retryable: false
      });
    }

    const sideInfo = op[side];
    if (!sideInfo || sideInfo.machineId !== machineId) {
      return buildCompletionResult(COMPLETION_PROJECTION_STATUSES.REJECTED, {
        reason: 'tunnel_side_machine_mismatch',
        retryable: false
      });
    }

    const now = new Date();
    const incomingReceipt = buildFencedOutcomeReceipt({
      outboxRecordId: normalizedOutboxRecordId,
      tunnelId,
      operationId,
      dispatchRevision,
      lifecycleGeneration,
      action,
      side,
      machineId,
      outcome,
      recordedAt: now
    });

    const otherSideInfo = op[otherSide];
    const otherStatus = otherSideInfo ? otherSideInfo.status : null;
    const otherCheck = inspectFencedSideSatisfaction({
      sideInfo: otherSideInfo,
      sideName: otherSide,
      tunnelId,
      operationId,
      dispatchRevision,
      lifecycleGeneration,
      action,
      isRollback
    });
    const otherSatisfied = otherCheck.satisfied;
    const otherFailed = SIDE_FAILURE_STATUSES.includes(otherStatus);

    // 1. Exact receipt classification when a per-side receipt already exists.
    if (sideInfo.outcomeReceipt != null) {
      const receiptCheck = classifyExistingOutcomeReceipt(
        sideInfo.outcomeReceipt,
        incomingReceipt
      );
      if (!receiptCheck.match) {
        return buildCompletionResult(COMPLETION_PROJECTION_STATUSES.REJECTED, {
          reason: receiptCheck.reason,
          retryable: false
        });
      }

      if (outcome === 'completed') {
        if (sideInfo.status !== 'completed') {
          return buildCompletionResult(COMPLETION_PROJECTION_STATUSES.REJECTED, {
            reason: 'receipt_side_status_inconsistent',
            retryable: false
          });
        }
        if (op.state === expectedTerminalState || RECOVERABLE_FAILED_STATES.has(op.state)) {
          return buildCompletionResult(COMPLETION_PROJECTION_STATUSES.ALREADY_CONVERGED, {
            reason: receiptCheck.reason,
            retryable: false,
            tunnel: doc
          });
        }
        if (op.state === expectedPreparingState || op.state === expectedQueuedState) {
          if (otherCheck.inconsistent) {
            return buildCompletionResult(COMPLETION_PROJECTION_STATUSES.REJECTED, {
              reason: 'other_side_receipt_inconsistent',
              retryable: false
            });
          }
          if (otherSatisfied) {
            const commitFilter = withDispatchRevisionMatch(
              withOperationGenerationMatch({
                _id: tunnelObjectId,
                org: orgId,
                isActive: true,
                'endpointReprovision.operationId': operationId,
                'endpointReprovision.revision': dispatchRevision,
                'endpointReprovision.action': action,
                'endpointReprovision.state': op.state,
                [`endpointReprovision.${side}.machineId`]: machineId,
                [`endpointReprovision.${side}.status`]: 'completed',
                [`endpointReprovision.${side}.outcomeReceipt.outboxRecordId`]:
                  incomingReceipt.outboxRecordId,
                [`endpointReprovision.${side}.outcomeReceipt.deliveryId`]:
                  incomingReceipt.deliveryId,
                [`endpointReprovision.${side}.outcomeReceipt.outcome`]: 'completed',
                [`endpointReprovision.${otherSide}.status`]: otherStatus,
                ...otherCheck.filterGuard
              }, lifecycleGeneration),
              dispatchRevision
            );
            const committedUsePrivate = op.targetUsePrivateEndpoints === true;
            const committed = await Tunnels.findOneAndUpdate(
              commitFilter,
              {
                $set: {
                  ...buildAdvancedOptionsUpdate(doc, committedUsePrivate),
                  lifecycleGeneration,
                  dispatchRevision,
                  pendingTunnelModification: false,
                  pendingTunnelModificationToken: null,
                  'endpointReprovision.tunnelGeneration': lifecycleGeneration,
                  'endpointReprovision.revision': dispatchRevision,
                  'endpointReprovision.state': expectedTerminalState,
                  'endpointReprovision.leaseExpiresAt': null,
                  'endpointReprovision.completedAt': now,
                  'endpointReprovision.updatedAt': now,
                  'endpointReprovision.lastError': ''
                }
              },
              { new: true }
            );
            if (committed) {
              return buildCompletionResult(COMPLETION_PROJECTION_STATUSES.APPLIED, {
                reason: null,
                retryable: false,
                tunnel: committed
              });
            }
            continue;
          }
          if (otherFailed) {
            const failFilter = withDispatchRevisionMatch(
              withOperationGenerationMatch({
                _id: tunnelObjectId,
                org: orgId,
                isActive: true,
                'endpointReprovision.operationId': operationId,
                'endpointReprovision.revision': dispatchRevision,
                'endpointReprovision.action': action,
                'endpointReprovision.state': op.state,
                [`endpointReprovision.${side}.machineId`]: machineId,
                [`endpointReprovision.${side}.status`]: 'completed',
                [`endpointReprovision.${side}.outcomeReceipt.outboxRecordId`]:
                  incomingReceipt.outboxRecordId,
                [`endpointReprovision.${side}.outcomeReceipt.deliveryId`]:
                  incomingReceipt.deliveryId,
                [`endpointReprovision.${side}.outcomeReceipt.outcome`]: 'completed',
                [`endpointReprovision.${otherSide}.status`]: otherStatus
              }, lifecycleGeneration),
              dispatchRevision
            );
            const transitionedFailed = await Tunnels.findOneAndUpdate(
              failFilter,
              {
                $set: {
                  pendingTunnelModification: true,
                  'endpointReprovision.state': expectedFailedState,
                  'endpointReprovision.leaseExpiresAt': null,
                  'endpointReprovision.updatedAt': now
                }
              },
              { new: true }
            );
            if (transitionedFailed) {
              return buildCompletionResult(COMPLETION_PROJECTION_STATUSES.APPLIED, {
                reason: null,
                retryable: false,
                tunnel: transitionedFailed
              });
            }
            continue;
          }
          return buildCompletionResult(COMPLETION_PROJECTION_STATUSES.ALREADY_CONVERGED, {
            reason: receiptCheck.reason,
            retryable: false,
            tunnel: doc
          });
        }
        return buildCompletionResult(COMPLETION_PROJECTION_STATUSES.REJECTED, {
          reason: 'receipt_aggregate_state_inconsistent',
          retryable: false
        });
      }

      if (!SIDE_FAILURE_STATUSES.includes(sideInfo.status) ||
          !RECOVERABLE_FAILED_STATES.has(op.state)) {
        return buildCompletionResult(COMPLETION_PROJECTION_STATUSES.REJECTED, {
          reason: 'receipt_aggregate_state_inconsistent',
          retryable: false
        });
      }
      return buildCompletionResult(COMPLETION_PROJECTION_STATUSES.ALREADY_CONVERGED, {
        reason: receiptCheck.reason,
        retryable: false,
        tunnel: doc
      });
    }

    // 2. No receipt yet: enforce strict state & side preconditions fail-closed.
    if (TERMINAL_STATES.has(op.state)) {
      return buildCompletionResult(COMPLETION_PROJECTION_STATUSES.REJECTED, {
        reason: 'tunnel_already_terminal_without_receipt',
        retryable: false
      });
    }
    if (!allowedStates || !allowedStates.has(op.state)) {
      return buildCompletionResult(COMPLETION_PROJECTION_STATUSES.REJECTED, {
        reason: 'tunnel_state_action_mismatch',
        retryable: false
      });
    }
    if (sideInfo.status === 'not_required') {
      return buildCompletionResult(COMPLETION_PROJECTION_STATUSES.REJECTED, {
        reason: 'side_not_required_conflict',
        retryable: false
      });
    }
    if (sideInfo.status === 'completed') {
      return buildCompletionResult(COMPLETION_PROJECTION_STATUSES.REJECTED, {
        reason: outcome === 'completed'
          ? 'side_completed_without_receipt'
          : 'conflicting_side_status',
        retryable: false
      });
    }
    const eligibleSideStatuses = outcome === 'completed'
      ? (RECOVERABLE_FAILED_STATES.has(op.state)
          ? ['pending', 'queued', 'enqueue_uncertain']
          : ['pending', 'queued'])
      : ['pending', 'queued', 'enqueue_uncertain'];
    if (!eligibleSideStatuses.includes(sideInfo.status)) {
      return buildCompletionResult(COMPLETION_PROJECTION_STATUSES.REJECTED, {
        reason: 'conflicting_side_status',
        retryable: false
      });
    }

    const isInFlightState =
      op.state === expectedPreparingState || op.state === expectedQueuedState;
    if (outcome === 'completed' && isInFlightState && otherCheck.inconsistent) {
      return buildCompletionResult(COMPLETION_PROJECTION_STATUSES.REJECTED, {
        reason: 'other_side_receipt_inconsistent',
        retryable: false
      });
    }

    // 3. Build single-document atomic CAS filter + update (receipt + side + aggregate + commit).
    const casFilter = withDispatchRevisionMatch(
      withOperationGenerationMatch({
        _id: tunnelObjectId,
        org: orgId,
        isActive: true,
        'endpointReprovision.operationId': operationId,
        'endpointReprovision.revision': dispatchRevision,
        'endpointReprovision.action': action,
        'endpointReprovision.state': op.state,
        [`endpointReprovision.${side}.machineId`]: machineId,
        [`endpointReprovision.${side}.status`]: sideInfo.status,
        [`endpointReprovision.${side}.outcomeReceipt`]: null,
        [`endpointReprovision.${otherSide}.status`]: otherStatus,
        ...(outcome === 'completed' && isInFlightState && otherSatisfied
          ? otherCheck.filterGuard
          : {})
      }, lifecycleGeneration),
      dispatchRevision
    );

    const updateSet = {
      lifecycleGeneration,
      dispatchRevision,
      'endpointReprovision.tunnelGeneration': lifecycleGeneration,
      'endpointReprovision.revision': dispatchRevision,
      'endpointReprovision.updatedAt': now,
      [`endpointReprovision.${side}.updatedAt`]: now,
      [`endpointReprovision.${side}.outcomeReceipt`]: incomingReceipt
    };
    if (jobIdStr != null) {
      updateSet[`endpointReprovision.${side}.jobId`] = jobIdStr;
    }

    let didCommitNow = false;
    if (outcome === 'completed') {
      updateSet[`endpointReprovision.${side}.status`] = 'completed';
      updateSet[`endpointReprovision.${side}.error`] = '';

      if (isInFlightState && otherSatisfied) {
        const committedUsePrivate = op.targetUsePrivateEndpoints === true;
        Object.assign(updateSet, buildAdvancedOptionsUpdate(doc, committedUsePrivate));
        updateSet.pendingTunnelModification = false;
        updateSet.pendingTunnelModificationToken = null;
        updateSet['endpointReprovision.state'] = expectedTerminalState;
        updateSet['endpointReprovision.leaseExpiresAt'] = null;
        updateSet['endpointReprovision.completedAt'] = now;
        updateSet['endpointReprovision.lastError'] = '';
        didCommitNow = true;
      } else if (isInFlightState && otherFailed) {
        updateSet.pendingTunnelModification = true;
        updateSet['endpointReprovision.state'] = expectedFailedState;
        updateSet['endpointReprovision.leaseExpiresAt'] = null;
      }
    } else {
      const nextAggregateState = RECOVERABLE_FAILED_STATES.has(op.state)
        ? op.state
        : expectedFailedState;
      updateSet.pendingTunnelModification = true;
      updateSet['endpointReprovision.state'] = nextAggregateState;
      updateSet['endpointReprovision.leaseExpiresAt'] = null;
      updateSet['endpointReprovision.lastError'] = resolvedError;
      updateSet[`endpointReprovision.${side}.status`] = 'failed';
      updateSet[`endpointReprovision.${side}.error`] = resolvedError;
    }

    const updated = await Tunnels.findOneAndUpdate(
      casFilter,
      { $set: updateSet },
      { new: true }
    );
    if (updated) {
      if (didCommitNow) {
        logger.info('Tunnel endpoint reprovision converged and committed', {
          params: {
            tunnelId,
            orgId,
            num: updated.num,
            operationId,
            tunnelGeneration: lifecycleGeneration,
            revision: dispatchRevision,
            state: expectedTerminalState,
            usePrivateEndpoints: op.targetUsePrivateEndpoints === true
          }
        });
      }
      return buildCompletionResult(COMPLETION_PROJECTION_STATUSES.APPLIED, {
        reason: null,
        retryable: false,
        tunnel: updated
      });
    }
  }

  return buildCompletionResult(COMPLETION_PROJECTION_STATUSES.REJECTED, {
    reason: 'tunnel_cas_contention',
    retryable: true,
    tunnel: null
  });
}

/**
 * Idempotent, receipt-backed single-document CAS completion reducer for fenced tunnel outbox
 * outcomes (`completed`, `failed`, `ambiguous`).
 * Returns an explicit `{ status: 'applied' | 'already-converged' | 'rejected', ... }` contract.
 * Never persists secrets, never writes to Redis/Kue, and rejects non-reprovision actions or
 * non-terminal/mismatched outbox decisions.
 */
async function handleFencedDispatchOutcome ({
  outcome,
  fence,
  record,
  completionClaimToken = null,
  jobId = null,
  errorMessage = '',
  requiresSyncBarrier = false
} = {}) {
  if (!fence || typeof fence !== 'object' || !record || typeof record !== 'object') {
    return buildCompletionResult(COMPLETION_PROJECTION_STATUSES.REJECTED, {
      reason: 'invalid_arguments',
      retryable: false
    });
  }
  if (fence.entityType !== 'tunnel' || record.entityType !== 'tunnel') {
    return buildCompletionResult(COMPLETION_PROJECTION_STATUSES.REJECTED, {
      reason: 'unsupported_entity_type',
      retryable: false
    });
  }
  if (!['reprovision', 'rollback'].includes(fence.action)) {
    return buildCompletionResult(COMPLETION_PROJECTION_STATUSES.REJECTED, {
      reason: 'non_reprovision_action',
      retryable: true
    });
  }
  if (!FENCED_TERMINAL_OUTCOMES.has(outcome)) {
    return buildCompletionResult(COMPLETION_PROJECTION_STATUSES.REJECTED, {
      reason: 'unsupported_outcome',
      retryable: false
    });
  }

  if (
    record.opId !== fence.opId ||
    record.revision !== fence.revision ||
    String(record.entityId) !== String(fence.entityId) ||
    record.machineId !== fence.machineId ||
    record.side !== fence.side ||
    record.action !== fence.action
  ) {
    logger.warn('Rejected fenced tunnel completion due to record/fence mismatch', {
      params: {
        opId: fence.opId,
        revision: fence.revision,
        side: fence.side
      }
    });
    return buildCompletionResult(COMPLETION_PROJECTION_STATUSES.REJECTED, {
      reason: 'record_fence_mismatch',
      retryable: false
    });
  }

  const requestedOutboxRecordId = normalizeOutboxRecordId(record._id);
  if (!requestedOutboxRecordId) {
    logger.warn('Rejected fenced tunnel completion without valid immutable outbox row ID', {
      params: {
        opId: fence.opId,
        revision: fence.revision,
        side: fence.side,
        outcome
      }
    });
    return buildCompletionResult(COMPLETION_PROJECTION_STATUSES.REJECTED, {
      reason: 'missing_or_invalid_outbox_record_id',
      retryable: false
    });
  }

  const tunnelId = String(fence.entityId);
  const recordOrgId = toIdString(record.org);
  const recordGeneration = record.intent && typeof record.intent === 'object'
    ? record.intent.lifecycleGeneration
    : undefined;

  if (
    !mongoose.Types.ObjectId.isValid(tunnelId) ||
    !mongoose.Types.ObjectId.isValid(recordOrgId) ||
    !isValidRevision(fence.revision) ||
    !isValidGeneration(recordGeneration) ||
    !['deviceA', 'deviceB'].includes(fence.side) ||
    typeof fence.opId !== 'string' ||
    !fence.opId.trim() ||
    typeof fence.machineId !== 'string' ||
    !fence.machineId.trim()
  ) {
    logger.warn(
      'Rejected fenced tunnel completion due to invalid identity, revision, or generation',
      {
        params: {
          opId: fence.opId,
          revision: fence.revision,
          side: fence.side,
          tunnelGeneration: recordGeneration
        }
      }
    );
    return buildCompletionResult(COMPLETION_PROJECTION_STATUSES.REJECTED, {
      reason: 'invalid_scope_identity',
      retryable: false
    });
  }

  if (!FENCED_TERMINAL_OUTCOMES.has(record.status) || record.status !== outcome) {
    logger.warn(
      'Rejected fenced tunnel completion due to non-terminal or mismatched outbox decision',
      {
        params: {
          opId: fence.opId,
          revision: fence.revision,
          side: fence.side,
          recordStatus: record.status || null,
          outcome
        }
      }
    );
    return buildCompletionResult(COMPLETION_PROJECTION_STATUSES.REJECTED, {
      reason: 'record_outcome_mismatch',
      retryable: false
    });
  }

  // Always verify the authoritative terminal outbox decision directly from the broker-owned
  // outbox store; never trust caller-provided dispatchToken or outboxVerified flags.
  const outboxStore = getOutboxStore();
  if (!outboxStore || typeof outboxStore.findOne !== 'function') {
    return buildCompletionResult(COMPLETION_PROJECTION_STATUSES.REJECTED, {
      reason: 'outbox_store_unavailable',
      retryable: false
    });
  }

  const authoritativeRecord = await outboxStore.findOne({
    opId: fence.opId,
    machineId: fence.machineId,
    entityType: 'tunnel',
    entityId: tunnelId,
    revision: fence.revision
  });
  if (!authoritativeRecord || typeof authoritativeRecord !== 'object') {
    logger.warn('Rejected fenced tunnel completion: authoritative outbox row not found', {
      params: {
        opId: fence.opId,
        revision: fence.revision,
        side: fence.side,
        outcome
      }
    });
    return buildCompletionResult(COMPLETION_PROJECTION_STATUSES.REJECTED, {
      reason: 'authoritative_outbox_not_found',
      retryable: false
    });
  }

  const authoritativeOutboxId = normalizeOutboxRecordId(authoritativeRecord._id);
  if (!authoritativeOutboxId) {
    logger.warn('Rejected fenced tunnel completion: authoritative outbox row lacks valid _id', {
      params: {
        opId: fence.opId,
        revision: fence.revision,
        side: fence.side,
        outcome
      }
    });
    return buildCompletionResult(COMPLETION_PROJECTION_STATUSES.REJECTED, {
      reason: 'missing_or_invalid_outbox_record_id',
      retryable: false
    });
  }
  if (authoritativeOutboxId !== requestedOutboxRecordId) {
    logger.warn('Rejected fenced tunnel completion due to outbox row ID mismatch', {
      params: {
        opId: fence.opId,
        revision: fence.revision,
        side: fence.side,
        outcome
      }
    });
    return buildCompletionResult(COMPLETION_PROJECTION_STATUSES.REJECTED, {
      reason: 'outbox_record_id_mismatch',
      retryable: false
    });
  }

  const authoritativeOrgId = toIdString(authoritativeRecord.org);
  const authoritativeGeneration =
    authoritativeRecord.intent && typeof authoritativeRecord.intent === 'object'
      ? authoritativeRecord.intent.lifecycleGeneration
      : undefined;
  if (
    authoritativeRecord.opId !== fence.opId ||
    authoritativeRecord.revision !== fence.revision ||
    authoritativeRecord.entityType !== 'tunnel' ||
    String(authoritativeRecord.entityId) !== tunnelId ||
    authoritativeRecord.machineId !== fence.machineId ||
    authoritativeRecord.side !== fence.side ||
    authoritativeRecord.action !== fence.action ||
    !mongoose.Types.ObjectId.isValid(authoritativeOrgId) ||
    authoritativeOrgId !== recordOrgId ||
    !isValidGeneration(authoritativeGeneration) ||
    authoritativeGeneration !== recordGeneration
  ) {
    logger.warn('Rejected fenced tunnel completion due to authoritative outbox identity mismatch', {
      params: {
        opId: fence.opId,
        revision: fence.revision,
        side: fence.side,
        outcome
      }
    });
    return buildCompletionResult(COMPLETION_PROJECTION_STATUSES.REJECTED, {
      reason: 'authoritative_outbox_identity_mismatch',
      retryable: false
    });
  }

  if (
    !FENCED_TERMINAL_OUTCOMES.has(authoritativeRecord.status) ||
    authoritativeRecord.status !== outcome
  ) {
    logger.warn(
      'Rejected fenced tunnel completion: authoritative outbox decision is ' +
      'non-terminal or mismatched',
      {
        params: {
          opId: fence.opId,
          revision: fence.revision,
          side: fence.side,
          authoritativeStatus: authoritativeRecord.status || null,
          outcome
        }
      }
    );
    return buildCompletionResult(COMPLETION_PROJECTION_STATUSES.REJECTED, {
      reason: 'authoritative_outbox_status_mismatch',
      retryable: false
    });
  }

  if (completionClaimToken !== null && completionClaimToken !== undefined) {
    const validClaimToken =
      typeof completionClaimToken === 'string' &&
      completionClaimToken.trim().length > 0 &&
      authoritativeRecord.completionClaimToken === completionClaimToken;
    if (!validClaimToken) {
      logger.warn('Rejected fenced tunnel completion due to mismatched completionClaimToken', {
        params: {
          opId: fence.opId,
          revision: fence.revision,
          side: fence.side,
          outcome
        }
      });
      return buildCompletionResult(COMPLETION_PROJECTION_STATUSES.REJECTED, {
        reason: 'completion_claim_token_mismatch',
        retryable: !authoritativeRecord.completionAppliedAt
      });
    }
  }

  const resolvedJobId = jobId != null
    ? jobId
    : (authoritativeRecord.kueJobId || null);
  const resolvedErrorMessage = errorMessage || authoritativeRecord.lastError || '';
  const resolvedSyncBarrier =
    authoritativeRecord.requiresSyncBarrier === true || requiresSyncBarrier === true;

  return reduceFencedTunnelOutcome({
    tunnelId,
    orgId: authoritativeOrgId,
    operationId: fence.opId,
    dispatchRevision: fence.revision,
    lifecycleGeneration: authoritativeGeneration,
    action: fence.action,
    side: fence.side,
    machineId: fence.machineId,
    outcome: authoritativeRecord.status,
    outboxRecordId: authoritativeOutboxId,
    jobId: resolvedJobId,
    errorMessage: resolvedErrorMessage,
    requiresSyncBarrier: resolvedSyncBarrier
  });
}

/**
 * Dispatcher and deviceQueue error callback for tunnelEndpointReprovision jobs.
 * Handles both dispatcher.error(jobId, data) and
 * deviceQueue.callErrorRegisteredCallback(jobId, response).
 */
const error = async (jobId, res) => {
  const payload = res && !res.operationId && res.data ? res.data : res;
  const genInfo = payload ? resolveCallbackGeneration(payload) : null;
  if (!payload || !payload.tunnelId || !payload.org || !payload.operationId ||
      !genInfo || !['deviceA', 'deviceB'].includes(payload.side)) {
    logger.warn('Tunnel endpoint reprovision error callback received invalid payload', {
      params: { jobId: jobId != null ? String(jobId) : null }
    });
    return null;
  }

  const jobIdStr = jobId != null ? String(jobId) : null;
  try {
    const failedDoc = await markSideFailed({
      tunnelId: payload.tunnelId,
      orgId: payload.org,
      operationId: payload.operationId,
      tunnelGeneration: genInfo.tunnelGeneration,
      requireMissingOpGen: genInfo.requireMissingOpGen,
      jobId: jobIdStr,
      side: payload.side,
      status: 'failed',
      errorMessage: payload.error || 'Device reprovision job failed'
    });
    return failedDoc;
  } catch (err) {
    logger.error('Tunnel endpoint reprovision error callback failed', {
      params: {
        tunnelId: payload.tunnelId,
        operationId: payload.operationId,
        tunnelGeneration: genInfo.tunnelGeneration,
        side: payload.side,
        jobId: jobIdStr,
        error: err.message
      }
    });
    return null;
  } finally {
    await scrubQueueJobSecrets(jobIdStr);
  }
};

/**
 * DeviceQueue remove callback for tunnelEndpointReprovision jobs removed before completion.
 */
const remove = async (job) => {
  if (!job || job._state === 'complete') return null;
  const payload = job?.data?.response?.data;
  const genInfo = payload ? resolveCallbackGeneration(payload) : null;
  if (!payload || !payload.tunnelId || !payload.org || !payload.operationId ||
      !genInfo || !['deviceA', 'deviceB'].includes(payload.side)) {
    return null;
  }

  try {
    return await markSideFailed({
      tunnelId: payload.tunnelId,
      orgId: payload.org,
      operationId: payload.operationId,
      tunnelGeneration: genInfo.tunnelGeneration,
      requireMissingOpGen: genInfo.requireMissingOpGen,
      jobId: job.id != null ? String(job.id) : null,
      side: payload.side,
      status: 'removed',
      errorMessage: 'Job removed from queue before completion'
    });
  } catch (err) {
    logger.error('Tunnel endpoint reprovision remove callback failed', {
      params: {
        tunnelId: payload.tunnelId,
        operationId: payload.operationId,
        tunnelGeneration: genInfo.tunnelGeneration,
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
    const job = await deviceQueues.getJobById(jobId, true);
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
 * broker callback was missed, or recovers an abandoned preparing operation whose
 * lease has durably expired. Never mutates an active preparing operation whose
 * lease has not expired, and never runs during GET or duplicate POST 409 checks.
 */
async function reconcileOperationFromQueue (tunnel, orgList) {
  const op = tunnel?.endpointReprovision;
  if (!op || tunnel.isActive !== true) {
    return tunnel;
  }

  const orgId = toIdString(tunnel.org);
  const tunnelId = toIdString(tunnel._id);
  const tunnelGeneration = getTunnelGeneration(tunnel);
  const opGeneration = getOpGeneration(op);

  if (opGeneration === null || opGeneration !== tunnelGeneration) {
    logger.warn('Ignoring endpoint reprovision with mismatched tunnel generation', {
      params: {
        tunnelId,
        orgId,
        operationId: op.operationId,
        opGeneration: op.tunnelGeneration,
        tunnelGeneration
      }
    });
    return tunnel;
  }

  // Recover an abandoned preparing state ONLY after its durable lease has expired
  if (op.state === 'preparing' || op.state === 'rollback_preparing') {
    const now = new Date();
    if (isPreparingLeaseExpired(op, now.getTime())) {
      const recoveredState = op.state === 'rollback_preparing'
        ? 'rollback_failed'
        : 'partial_queue_failed';
      await Tunnels.findOneAndUpdate(
        withExpiredPreparingLeaseFilter(
          withOperationGenerationMatch({
            _id: tunnel._id,
            org: orgId,
            isActive: true,
            'endpointReprovision.operationId': op.operationId,
            'endpointReprovision.state': op.state
          }, tunnelGeneration),
          now
        ),
        {
          $set: {
            lifecycleGeneration: tunnelGeneration,
            pendingTunnelModification: true,
            'endpointReprovision.tunnelGeneration': tunnelGeneration,
            'endpointReprovision.state': recoveredState,
            'endpointReprovision.leaseExpiresAt': null,
            'endpointReprovision.lastError': op.lastError ||
              'Preparing lease expired (abandoned enqueue); rollback required',
            'endpointReprovision.updatedAt': now
          }
        },
        { new: true }
      );
      const reloaded = await loadPopulatedTunnel(tunnelId, orgList);
      return reloaded || tunnel;
    }
    return tunnel;
  }

  const isCommittableState = op.state === 'queued' || op.state === 'rollback_queued';
  const isFailedReconcilableState = RECOVERABLE_FAILED_STATES.has(op.state);
  if (!isCommittableState && !isFailedReconcilableState) {
    return tunnel;
  }

  let changed = false;

  if (isValidRevision(op.revision)) {
    const outboxStore = getOutboxStore();
    for (const side of ['deviceA', 'deviceB']) {
      const sideInfo = op[side];
      if (!sideInfo || !sideInfo.machineId) continue;

      const outboxDoc = await outboxStore.findOne({
        opId: op.operationId,
        machineId: sideInfo.machineId,
        entityType: 'tunnel',
        entityId: tunnelId,
        revision: op.revision
      });
      if (!outboxDoc) {
        continue;
      }

      if (FENCED_TERMINAL_OUTCOMES.has(outboxDoc.status)) {
        // Always reduce through the exact same tunnel-document CAS reducer, which verifies
        // the authoritative terminal outbox decision and immutable row ID directly.
        const outcomeResult = await handleFencedDispatchOutcome({
          outcome: outboxDoc.status,
          fence: {
            version: 1,
            opId: outboxDoc.opId,
            revision: outboxDoc.revision,
            entityType: 'tunnel',
            entityId: tunnelId,
            machineId: outboxDoc.machineId,
            side,
            action: outboxDoc.action
          },
          record: outboxDoc,
          jobId: outboxDoc.kueJobId || sideInfo.jobId || null,
          errorMessage: outboxDoc.lastError || '',
          requiresSyncBarrier: outboxDoc.requiresSyncBarrier === true
        });
        if (isProvenCompletionProjection(outcomeResult)) {
          // Outbox acknowledgement token CAS is kept strictly separate from tunnel reduction:
          // reconciliation does NOT hold a completionClaimToken, so it ONLY acknowledges
          // unowned rows (completionClaimToken: null, completionLeaseExpiresAt: null) and
          // NEVER clears an active outbox claim token owned by another worker.
          if (
            !outboxDoc.completionAppliedAt &&
            !outboxDoc.completionClaimToken &&
            typeof outboxStore.updateOne === 'function'
          ) {
            try {
              const appliedAt = new Date();
              await outboxStore.updateOne(
                {
                  _id: outboxDoc._id,
                  opId: outboxDoc.opId,
                  machineId: outboxDoc.machineId,
                  entityType: 'tunnel',
                  entityId: tunnelId,
                  revision: outboxDoc.revision,
                  status: outboxDoc.status,
                  completionAppliedAt: null,
                  completionClaimToken: null,
                  completionLeaseExpiresAt: null
                },
                {
                  $set: {
                    completionAppliedAt: appliedAt,
                    completionState: 'applied',
                    completionLastError: '',
                    nextCompletionRetryAt: null,
                    completionEscalatedAt: null,
                    completionEscalationReason: '',
                    updatedAt: appliedAt
                  }
                }
              );
            } catch {
              // Best-effort completion marker; Tunnel state is already converged.
            }
          }
          if (outcomeResult.status === COMPLETION_PROJECTION_STATUSES.APPLIED) {
            changed = true;
          }
        } else if (
          !outboxDoc.completionAppliedAt &&
          !outboxDoc.completionClaimToken &&
          typeof outboxStore.updateOne === 'function'
        ) {
          try {
            const safeReason = sanitizeCallbackErrorMessage(
              (outcomeResult && outcomeResult.reason) || 'Reconcile completion rejected'
            );
            await outboxStore.updateOne(
              {
                _id: outboxDoc._id,
                opId: outboxDoc.opId,
                machineId: outboxDoc.machineId,
                entityType: 'tunnel',
                entityId: tunnelId,
                revision: outboxDoc.revision,
                status: outboxDoc.status,
                completionAppliedAt: null,
                completionClaimToken: null,
                completionLeaseExpiresAt: null
              },
              {
                $set: {
                  completionLastError: safeReason,
                  updatedAt: new Date()
                }
              }
            );
          } catch {
            // Best-effort error recording; completionAppliedAt remains null for recovery.
          }
        }
      } else if (
        isCommittableState &&
        sideInfo.status === 'queued' &&
        outboxDoc.status === 'queued' &&
        !outboxDoc.dispatchToken &&
        !outboxDoc.dispatchLeaseExpiresAt
      ) {
        // NEVER infer device failure or call markSideFailed from an ephemeral Kue missing/failed
        // snapshot. Instead, for genuinely orphaned pre-dispatch 'queued' rows, use atomic outbox
        // relay recovery CAS ('queued' -> 'pending_enqueue', guarded by dispatchToken: null) so
        // an active dispatch claim or delayed successful receipt is never disrupted.
        const outboxRecordId = normalizeOutboxRecordId(outboxDoc._id);
        if (!outboxRecordId) continue;
        const activeJobId = outboxDoc.kueJobId || sideInfo.jobId;
        const summary = activeJobId
          ? await readQueueJobSummary(activeJobId)
          : { state: 'missing', error: null };
        if (summary.state === 'failed' || summary.state === 'missing') {
          const [newer, barrier, inFlight] = await Promise.all([
            outboxStore.findOne({
              entityType: 'tunnel',
              entityId: tunnelId,
              machineId: sideInfo.machineId,
              revision: { $gt: op.revision }
            }),
            outboxStore.findOne({
              entityType: 'tunnel',
              entityId: tunnelId,
              machineId: sideInfo.machineId,
              status: 'ambiguous',
              requiresSyncBarrier: true
            }),
            outboxStore.findOne({
              entityType: 'tunnel',
              entityId: tunnelId,
              machineId: sideInfo.machineId,
              status: 'dispatching',
              opId: { $ne: outboxDoc.opId }
            })
          ]);
          if (newer || barrier || inFlight) continue;

          const recoveryFilter = {
            _id: outboxDoc._id,
            opId: outboxDoc.opId,
            machineId: outboxDoc.machineId,
            entityType: 'tunnel',
            entityId: tunnelId,
            revision: op.revision,
            status: 'queued',
            kueJobId: outboxDoc.kueJobId,
            dispatchToken: null,
            dispatchLeaseExpiresAt: null
          };
          const recoveryUpdate = {
            $set: {
              status: 'pending_enqueue',
              kueJobId: null,
              relayToken: null,
              relayLeaseExpiresAt: null,
              nextEnqueueAt: null,
              updatedAt: new Date()
            }
          };
          let recovered = false;
          try {
            if (typeof outboxStore.findOneAndUpdate === 'function') {
              const res = await outboxStore.findOneAndUpdate(
                recoveryFilter,
                recoveryUpdate,
                { new: true }
              );
              recovered = Boolean(res);
            } else if (typeof outboxStore.updateOne === 'function') {
              const res = await outboxStore.updateOne(recoveryFilter, recoveryUpdate);
              recovered = Boolean(
                res && (res.modifiedCount > 0 || res.nModified > 0 || res.matchedCount > 0)
              );
            }
          } catch (err) {
            logger.warn('Failed to return orphaned queued outbox intent for relay recovery', {
              params: {
                tunnelId,
                operationId: op.operationId,
                revision: op.revision,
                side,
                error: sanitizeCallbackErrorMessage(err && err.message ? err.message : err)
              }
            });
          }
          if (recovered) {
            logger.info(
              'Returned orphaned queued tunnel outbox intent to pending_enqueue for relay recovery',
              {
                params: {
                  tunnelId,
                  operationId: op.operationId,
                  revision: op.revision,
                  side,
                  priorQueueState: summary.state
                }
              }
            );
          }
        }
      }
    }
  } else {
    for (const side of ['deviceA', 'deviceB']) {
      const sideInfo = op[side];
      if (!sideInfo || sideInfo.status !== 'queued' || !sideInfo.jobId) continue;

      const summary = await readQueueJobSummary(sideInfo.jobId);
      if (summary.state === 'complete') {
        await complete(sideInfo.jobId, {
          tunnelId,
          org: orgId,
          operationId: op.operationId,
          tunnelGeneration,
          side
        });
        changed = true;
      } else if (summary.state === 'failed') {
        await markSideFailed({
          tunnelId,
          orgId,
          operationId: op.operationId,
          tunnelGeneration,
          jobId: sideInfo.jobId,
          side,
          status: 'failed',
          errorMessage: summary.error || 'Job failed in device queue'
        });
        await scrubQueueJobSecrets(sideInfo.jobId);
        changed = true;
      } else if (summary.state === 'missing') {
        await markSideFailed({
          tunnelId,
          orgId,
          operationId: op.operationId,
          tunnelGeneration,
          jobId: sideInfo.jobId,
          side,
          status: 'removed',
          errorMessage: 'Job missing from device queue before completion'
        });
        changed = true;
      }
    }
  }

  if (!changed) {
    if (isCommittableState) {
      const isRollback = op.state === 'rollback_queued';
      if (isSideSatisfied(op.deviceA, isRollback) && isSideSatisfied(op.deviceB, isRollback)) {
        const committed = await tryCommitOperation(tunnel, op.operationId, op.state);
        if (committed && committed.endpointReprovision?.state !== op.state) {
          const reloaded = await loadPopulatedTunnel(tunnelId, orgList);
          return reloaded || tunnel;
        }
      }
    }
    return tunnel;
  }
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
  tunnelGeneration,
  action,
  side,
  deviceId,
  cutoverEpoch = null
}) {
  if (!isValidGeneration(tunnelGeneration)) {
    throw new Error(`Invalid tunnel generation for ${side}`);
  }
  const activeConfigs = outboxRuntime.configs || configs;
  await cutoverGuard.assertLegacyProducerPreEnqueue({
    configs: activeConfigs,
    expectedEpoch: cutoverEpoch,
    tunnelId,
    operationId,
    side
  });
  const job = await getActiveQueue().addJob(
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
        tunnelGeneration,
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

/**
 * Derives an immutable, strictly allowlisted per-side durable outbox intent from the
 * authoritative locked Tunnel document. Never reads or embeds PSK keys or task payloads.
 */
function buildSideOutboxIntent ({ tunnel, side }) {
  if (!tunnel || typeof tunnel !== 'object') {
    throw createHttpError(500, 'Authoritative tunnel document is required to build outbox intent');
  }
  if (!['deviceA', 'deviceB'].includes(side)) {
    throw createHttpError(500, `Invalid tunnel outbox side "${side}"`);
  }

  const op = tunnel.endpointReprovision;
  if (!op || typeof op !== 'object') {
    throw createHttpError(500, 'Authoritative tunnel endpointReprovision state is missing');
  }

  const orgId = toIdString(tunnel.org);
  const entityId = toIdString(tunnel._id);
  const tunnelGeneration = getAuthoritativeTunnelGeneration(tunnel);
  const opGeneration = getOpGeneration(op);
  const revision = op.revision;
  const tunnelDispatchRevision = getTunnelDispatchRevision(tunnel);
  const operationId = op.operationId;
  const action = op.action;

  if (!mongoose.Types.ObjectId.isValid(orgId) || !mongoose.Types.ObjectId.isValid(entityId)) {
    throw createHttpError(500, 'Authoritative tunnel identity or organization ID is invalid');
  }
  if (tunnelGeneration === null || opGeneration === null || tunnelGeneration !== opGeneration) {
    throw createHttpError(409, 'Authoritative tunnel lifecycleGeneration mismatch');
  }
  if (!isValidRevision(revision) || tunnelDispatchRevision !== revision) {
    throw createHttpError(409, 'Authoritative tunnel dispatchRevision mismatch');
  }
  if (!operationId || typeof operationId !== 'string') {
    throw createHttpError(500, 'Authoritative tunnel operationId is missing');
  }
  if (!['reprovision', 'rollback'].includes(action)) {
    throw createHttpError(500, `Unsupported tunnel outbox action "${action}"`);
  }

  const deviceA = tunnel.deviceA;
  const deviceB = tunnel.deviceB;
  const machineA = deviceA?.machineId || '';
  const machineB = deviceB?.machineId || '';
  if (!machineA || !machineB || machineA === machineB) {
    throw createHttpError(400, 'Tunnel devices must have distinct non-empty machineIds');
  }

  const targetDevice = side === 'deviceA' ? deviceA : deviceB;
  const opSide = op[side];
  if (!opSide || opSide.machineId !== targetDevice.machineId) {
    throw createHttpError(409, `Authoritative ${side} machineId mismatch`);
  }

  const intentMetadata = {
    targetUsePrivateEndpoints: op.targetUsePrivateEndpoints === true,
    previousUsePrivateEndpoints: op.previousUsePrivateEndpoints === true,
    lifecycleGeneration: tunnelGeneration,
    trigger: action
  };
  if (Number.isInteger(tunnel.num) && tunnel.num >= 1) {
    intentMetadata.tunnelNum = tunnel.num;
  }
  if (['psk', 'ikev2', 'none'].includes(tunnel.encryptionMethod)) {
    intentMetadata.encryptionMethod = tunnel.encryptionMethod;
  }

  const { validateFenceFields, validateOutboxIntent } = getDispatchOutbox();
  const validatedFence = validateFenceFields({
    opId: operationId,
    revision,
    entityType: 'tunnel',
    entityId,
    machineId: targetDevice.machineId,
    side,
    action
  });
  const validatedIntent = validateOutboxIntent(intentMetadata);

  return Object.freeze({
    org: orgId,
    entityType: validatedFence.entityType,
    entityId: validatedFence.entityId,
    machineId: validatedFence.machineId,
    side: validatedFence.side,
    opId: validatedFence.opId,
    revision: validatedFence.revision,
    action: validatedFence.action,
    intent: Object.freeze(validatedIntent)
  });
}

async function persistAndEnqueueSideOutbox ({ outboxStore, queue, intentSpec, username }) {
  const activeConfigs = outboxRuntime.configs || configs;
  await cutoverGuard.assertProducerAdmission({
    mode: 'fenced',
    configs: activeConfigs
  });
  const { createDurableIntent, enqueueFromOutbox } = getDispatchOutbox();
  try {
    await createDurableIntent({
      store: outboxStore,
      org: intentSpec.org,
      entityType: intentSpec.entityType,
      entityId: intentSpec.entityId,
      machineId: intentSpec.machineId,
      side: intentSpec.side,
      opId: intentSpec.opId,
      revision: intentSpec.revision,
      action: intentSpec.action,
      intent: intentSpec.intent
    });
  } catch (createErr) {
    // Confirm fail-closed whether the outbox record was persisted (e.g., if create succeeded
    // and the follow-up supersession updateMany threw). Only mark intentPersisted=false when
    // absence is verified.
    let persisted = true;
    if (outboxStore && typeof outboxStore.findOne === 'function') {
      try {
        const existing = await outboxStore.findOne({
          opId: intentSpec.opId,
          machineId: intentSpec.machineId
        });
        persisted = Boolean(existing);
      } catch {
        persisted = true;
      }
    }
    createErr.intentPersisted = persisted;
    throw createErr;
  }

  let job;
  try {
    await cutoverGuard.assertProducerAdmission({
      mode: 'fenced',
      configs: activeConfigs
    });
    job = await enqueueFromOutbox({
      store: outboxStore,
      queue,
      opId: intentSpec.opId,
      machineId: intentSpec.machineId,
      org: intentSpec.org,
      username,
      response: { method: 'fencedOutbox', data: {} },
      queueOptions: { priority: 'normal', attempts: 1, removeOnComplete: false }
    });
  } catch (enqueueErr) {
    enqueueErr.intentPersisted = true;
    throw enqueueErr;
  }

  if (!job || job.id == null) {
    const missingIdErr = new Error(
      `Device queue did not return a job ID for ${intentSpec.side}`
    );
    missingIdErr.intentPersisted = true;
    throw missingIdErr;
  }
  return String(job.id);
}

async function finalizeQueuedState ({
  tunnelId,
  orgId,
  operationId,
  tunnelGeneration,
  preparingState,
  queuedState,
  failedState,
  sideBUpdate
}) {
  if (!isValidGeneration(tunnelGeneration)) {
    throw createHttpError(500, 'Invalid tunnel generation during queued state finalization');
  }

  const now = new Date();
  const tunnelObjectId = new mongoose.Types.ObjectId(tunnelId);
  const baseFilter = withOperationGenerationMatch({
    _id: tunnelObjectId,
    org: orgId,
    isActive: true,
    'endpointReprovision.operationId': operationId
  }, tunnelGeneration);

  // 1. Only write deviceB fields if deviceB is still pending and preparing lease is active
  //    (never clobber fast callbacks or uncertain state, and refuse expired lease)
  if (sideBUpdate) {
    await Tunnels.findOneAndUpdate(
      withActivePreparingLeaseFilter({
        ...baseFilter,
        'endpointReprovision.state': preparingState,
        'endpointReprovision.deviceB.status': 'pending'
      }, now),
      {
        $set: {
          'endpointReprovision.deviceB.jobId': sideBUpdate.jobId,
          'endpointReprovision.deviceB.status': sideBUpdate.status,
          'endpointReprovision.deviceB.error': '',
          'endpointReprovision.deviceB.updatedAt': now,
          'endpointReprovision.updatedAt': now
        }
      },
      { new: true }
    );
  }

  // 2. Re-read authoritative state after side B write so concurrent fast callbacks are observed
  let doc = await Tunnels.findOne(baseFilter);
  if (!doc || !doc.endpointReprovision) {
    throw createHttpError(409, 'Preparing operation ownership lost during finalization');
  }

  // Backfill deviceB.jobId ONLY if still null without touching status/error
  if (sideBUpdate?.jobId && doc.endpointReprovision.deviceB?.jobId == null) {
    const backfilled = await Tunnels.findOneAndUpdate(
      {
        ...baseFilter,
        'endpointReprovision.deviceB.jobId': null
      },
      {
        $set: {
          'endpointReprovision.deviceB.jobId': sideBUpdate.jobId,
          'endpointReprovision.updatedAt': new Date()
        }
      },
      { new: true }
    );
    if (backfilled) doc = backfilled;
  }

  // 3. CAS transition from preparingState ONLY if state is unchanged and lease is active
  //    (when transitioning to queuedState); re-read/reconcile on CAS miss
  const op = doc.endpointReprovision;
  if (op.state === preparingState) {
    const anySideFailed = [op.deviceA?.status, op.deviceB?.status].some(
      s => SIDE_FAILURE_STATUSES.includes(s)
    );
    const nextState = anySideFailed ? failedState : queuedState;
    const transitionNow = new Date();
    let casFilter = {
      ...baseFilter,
      'endpointReprovision.state': preparingState
    };
    if (!anySideFailed) {
      casFilter['endpointReprovision.deviceA.status'] = { $nin: SIDE_FAILURE_STATUSES };
      casFilter['endpointReprovision.deviceB.status'] = { $nin: SIDE_FAILURE_STATUSES };
      casFilter = withActivePreparingLeaseFilter(casFilter, transitionNow);
    }

    const transitioned = await Tunnels.findOneAndUpdate(
      casFilter,
      {
        $set: {
          'endpointReprovision.state': nextState,
          'endpointReprovision.leaseExpiresAt': null,
          'endpointReprovision.updatedAt': transitionNow
        }
      },
      { new: true }
    );
    if (transitioned) {
      doc = transitioned;
    } else {
      const refreshed = await Tunnels.findOne(baseFilter);
      if (!refreshed || !refreshed.endpointReprovision) {
        throw createHttpError(409, 'Preparing operation ownership lost during finalization');
      }
      doc = refreshed;
      const refreshedOp = doc.endpointReprovision;
      if (refreshedOp.state === preparingState) {
        const refreshedFailed = [refreshedOp.deviceA?.status, refreshedOp.deviceB?.status].some(
          s => SIDE_FAILURE_STATUSES.includes(s)
        );
        if (refreshedFailed) {
          const failedDoc = await Tunnels.findOneAndUpdate(
            {
              ...baseFilter,
              'endpointReprovision.state': preparingState
            },
            {
              $set: {
                'endpointReprovision.state': failedState,
                'endpointReprovision.leaseExpiresAt': null,
                'endpointReprovision.updatedAt': new Date()
              }
            },
            { new: true }
          );
          if (failedDoc) doc = failedDoc;
        } else {
          throw createHttpError(409, 'Preparing lease expired before finalization');
        }
      }
    }
  }

  // 4. Commit ONLY if both sides are satisfied and state is unchanged at queuedState
  if (doc.endpointReprovision?.state === queuedState) {
    doc = await tryCommitOperation(doc, operationId, queuedState);
  }

  return doc;
}

async function executeSideQueueSequence ({
  tunnel,
  orgId,
  operationId,
  tunnelGeneration,
  action,
  user,
  targetUsePrivateEndpoints,
  needA,
  needB,
  preparingState,
  queuedState,
  partialFailState,
  priorPendingFlag,
  priorEndpointReprovision,
  useDurableOutbox = false,
  cutoverEpoch = null
}) {
  const tunnelId = toIdString(tunnel._id);
  const deviceA = tunnel.deviceA;
  const deviceB = tunnel.deviceB;
  const username = user?.username || 'system';
  const actionLabel = action === 'rollback' ? 'Rollback' : 'Reprovision';
  const failedState = action === 'rollback' ? 'rollback_failed' : 'failed';
  const opBaseFilter = withOperationGenerationMatch({
    _id: tunnel._id,
    org: orgId,
    isActive: true,
    'endpointReprovision.operationId': operationId
  }, tunnelGeneration);

  const renewPreparingLease = async () => {
    try {
      const now = new Date();
      const nextLease = new Date(now.getTime() + PREPARING_LEASE_MS);
      await Tunnels.updateOne(
        withActivePreparingLeaseFilter({
          ...opBaseFilter,
          'endpointReprovision.state': preparingState
        }, now),
        {
          $set: {
            'endpointReprovision.leaseExpiresAt': nextLease,
            'endpointReprovision.updatedAt': now
          }
        }
      );
    } catch {
      // Best-effort lease heartbeat; CAS transitions guard against expiry
    }
  };

  const leaseHeartbeat = setInterval(renewPreparingLease, LEASE_RENEW_INTERVAL_MS);
  if (typeof leaseHeartbeat.unref === 'function') {
    leaseHeartbeat.unref();
  }

  try {
    return await executeSideQueueSequenceInner({
      tunnel,
      tunnelId,
      deviceA,
      deviceB,
      username,
      actionLabel,
      failedState,
      opBaseFilter,
      orgId,
      operationId,
      tunnelGeneration,
      action,
      targetUsePrivateEndpoints,
      needA,
      needB,
      preparingState,
      queuedState,
      partialFailState,
      priorPendingFlag,
      priorEndpointReprovision,
      useDurableOutbox,
      cutoverEpoch
    });
  } finally {
    clearInterval(leaseHeartbeat);
  }
}

async function executeSideQueueSequenceInner ({
  tunnel,
  tunnelId,
  deviceA,
  deviceB,
  username,
  actionLabel,
  failedState,
  opBaseFilter,
  orgId,
  operationId,
  tunnelGeneration,
  action,
  targetUsePrivateEndpoints,
  needA,
  needB,
  preparingState,
  queuedState,
  partialFailState,
  priorPendingFlag,
  priorEndpointReprovision,
  useDurableOutbox = false,
  cutoverEpoch = null
}) {
  const restorePriorLockBeforeAnyJob = async () => {
    try {
      await Tunnels.updateOne(
        withActivePreparingLeaseFilter({
          ...opBaseFilter,
          'endpointReprovision.state': preparingState
        }, new Date()),
        {
          $set: {
            pendingTunnelModification: priorPendingFlag === true,
            pendingTunnelModificationToken: null,
            endpointReprovision: priorEndpointReprovision
          }
        }
      );
    } catch (restoreErr) {
      logger.error('Failed to release reprovision lock after pre-queue error', {
        params: { tunnelId, orgId, operationId, tunnelGeneration, error: restoreErr.message }
      });
    }
  };

  let tasksA;
  let tasksB;
  let intentA = null;
  let intentB = null;
  let outboxStore = null;
  let activeQueue = null;

  if (useDurableOutbox) {
    try {
      if (needA) intentA = buildSideOutboxIntent({ tunnel, side: 'deviceA' });
      if (needB) intentB = buildSideOutboxIntent({ tunnel, side: 'deviceB' });
      outboxStore = getOutboxStore();
      activeQueue = getActiveQueue();
    } catch (intentErr) {
      await restorePriorLockBeforeAnyJob();
      throw createHttpError(
        intentErr.status || 500,
        intentErr.message || 'Failed to construct durable tunnel reprovision intent'
      );
    }
  } else {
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
  }

  // Re-verify connectivity right before Queue A
  const connections = getConnections();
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
    const stillOwnsBeforeA = await assertAndRenewPreparingLease({
      opBaseFilter,
      preparingState,
      side: 'deviceA'
    });
    if (!stillOwnsBeforeA) {
      return {
        code: 409,
        body: {
          status: 'lease_expired',
          reprovisioned: false,
          rollbackRequired: false,
          operationId,
          ids: jobIds,
          message: 'Preparing lease expired or operation ownership lost before queueing deviceA'
        }
      };
    }

    try {
      if (useDurableOutbox) {
        jobAId = await persistAndEnqueueSideOutbox({
          outboxStore,
          queue: activeQueue,
          intentSpec: intentA,
          username
        });
      } else {
        jobAId = await enqueueSideJob({
          machineId: deviceA.machineId,
          username,
          orgId,
          title: `${actionLabel} tunnel #${tunnel.num} endpoints on ${deviceA.hostname}`,
          tasks: tasksA,
          tunnelId,
          num: tunnel.num,
          operationId,
          tunnelGeneration,
          action,
          side: 'deviceA',
          deviceId: toIdString(deviceA._id),
          cutoverEpoch
        });
      }
      jobIds.push(jobAId);
    } catch (errA) {
      const uncertainJobId = errA?.cause?.job?.id != null
        ? String(errA.cause.job.id)
        : (errA?.job?.id != null ? String(errA.job.id) : null);
      const intentPersistedA = useDurableOutbox && errA?.intentPersisted !== false;
      if (!uncertainJobId && !intentPersistedA) {
        // Zero outbox intents persisted and zero jobs saved to queue: release lock cleanly
        await restorePriorLockBeforeAnyJob();
        throw createHttpError(
          errA.status || 502,
          `Failed to queue ${action} job for deviceA: ${errA.message}`
        );
      }

      if (uncertainJobId) jobIds.push(uncertainJobId);

      // Durable outbox intent persisted or Kue saved the job before post-save failed ->
      // keep durable lock without clobbering so rollback supersedes this revision
      const now = new Date();
      const uncertainRes = await Tunnels.updateOne(
        withActivePreparingLeaseFilter({
          ...opBaseFilter,
          'endpointReprovision.state': preparingState,
          'endpointReprovision.deviceA.status': 'pending'
        }, now),
        {
          $set: {
            pendingTunnelModification: true,
            'endpointReprovision.state': partialFailState,
            'endpointReprovision.leaseExpiresAt': null,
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
      if (!uncertainRes || uncertainRes.matchedCount === 0) {
        await Tunnels.updateOne(
          withActivePreparingLeaseFilter({
            ...opBaseFilter,
            'endpointReprovision.state': preparingState
          }, now),
          {
            $set: {
              pendingTunnelModification: true,
              'endpointReprovision.state': partialFailState,
              'endpointReprovision.leaseExpiresAt': null,
              'endpointReprovision.lastError': errA.message,
              'endpointReprovision.updatedAt': now
            }
          }
        );
      }
      return {
        code: 502,
        body: {
          status: partialFailState,
          reprovisioned: false,
          rollbackRequired: true,
          operationId,
          ids: jobIds,
          message: intentPersistedA
            ? `Device A durable intent persisted but queue handoff failed: ${errA.message}`
            : `Device A job enqueue uncertain after queue save: ${errA.message}`
        }
      };
    }

    // Persist Job A ID durably before touching Device B without clobbering fast callbacks
    try {
      const now = new Date();
      let docA = await Tunnels.findOneAndUpdate(
        withActivePreparingLeaseFilter({
          ...opBaseFilter,
          'endpointReprovision.state': preparingState,
          'endpointReprovision.deviceA.status': 'pending'
        }, now),
        {
          $set: {
            'endpointReprovision.deviceA.jobId': jobAId,
            'endpointReprovision.deviceA.status': 'queued',
            'endpointReprovision.deviceA.error': '',
            'endpointReprovision.deviceA.updatedAt': now,
            'endpointReprovision.leaseExpiresAt': new Date(now.getTime() + PREPARING_LEASE_MS),
            'endpointReprovision.updatedAt': now
          }
        },
        { new: true }
      );
      if (!docA) {
        docA = await Tunnels.findOne(opBaseFilter);
        if (!docA || !docA.endpointReprovision) {
          return {
            code: 409,
            body: {
              status: 'lease_expired',
              reprovisioned: false,
              rollbackRequired: true,
              operationId,
              ids: jobIds,
              message: 'Preparing operation ownership lost while persisting deviceA job'
            }
          };
        }
        if (docA.endpointReprovision.deviceA?.jobId == null) {
          const backfilledA = await Tunnels.findOneAndUpdate(
            {
              ...opBaseFilter,
              'endpointReprovision.deviceA.jobId': null
            },
            {
              $set: {
                'endpointReprovision.deviceA.jobId': jobAId,
                'endpointReprovision.updatedAt': new Date()
              }
            },
            { new: true }
          );
          if (backfilledA) docA = backfilledA;
        }
        const opA = docA.endpointReprovision;
        const sideAFailed = SIDE_FAILURE_STATUSES.includes(opA.deviceA?.status);
        const leaseExpiredA = opA.state === preparingState && isPreparingLeaseExpired(opA);
        if (leaseExpiredA) {
          return {
            code: 409,
            body: {
              status: 'lease_expired',
              reprovisioned: false,
              rollbackRequired: true,
              operationId,
              ids: jobIds,
              message: 'Preparing lease expired while persisting deviceA job',
              tunnel: sanitizeTunnelSummary(docA),
              endpointReprovision: sanitizeReprovisionState(opA)
            }
          };
        }
        if (opA.state !== preparingState || sideAFailed) {
          if (!needB && !sideAFailed && TERMINAL_STATES.has(opA.state)) {
            // Fast single-side rollback (deviceB not_required) already converged atomically!
            // Fall through cleanly to finalizeQueuedState, which preserves terminal state.
          } else {
            if (sideAFailed && needB && opA.deviceB?.status === 'pending') {
              const markedB = await Tunnels.findOneAndUpdate(
                {
                  ...opBaseFilter,
                  'endpointReprovision.deviceB.status': 'pending'
                },
                {
                  $set: {
                    'endpointReprovision.deviceB.status': 'not_queued',
                    'endpointReprovision.deviceB.updatedAt': new Date(),
                    'endpointReprovision.updatedAt': new Date()
                  }
                },
                { new: true }
              );
              if (markedB) docA = markedB;
            }
            if (sideAFailed && docA.endpointReprovision?.state === preparingState) {
              const failedDocA = await Tunnels.findOneAndUpdate(
                {
                  ...opBaseFilter,
                  'endpointReprovision.state': preparingState
                },
                {
                  $set: {
                    'endpointReprovision.state': failedState,
                    'endpointReprovision.leaseExpiresAt': null,
                    'endpointReprovision.updatedAt': new Date()
                  }
                },
                { new: true }
              );
              if (failedDocA) docA = failedDocA;
            }
            return {
              code: sideAFailed ? 502 : 409,
              body: {
                status: docA.endpointReprovision?.state || failedState,
                reprovisioned: false,
                rollbackRequired: true,
                operationId,
                ids: jobIds,
                message: docA.endpointReprovision?.lastError ||
                  (sideAFailed
                    ? 'Device A job failed before device B enqueue'
                    : 'Preparing operation state changed before device B enqueue'),
                tunnel: sanitizeTunnelSummary(docA),
                endpointReprovision: sanitizeReprovisionState(docA.endpointReprovision)
              }
            };
          }
        }
      }
    } catch (persistAErr) {
      // Do NOT clear pendingTunnelModification; job A is already queued
      try {
        await Tunnels.updateOne(
          withActivePreparingLeaseFilter({
            ...opBaseFilter,
            'endpointReprovision.state': preparingState
          }, new Date()),
          {
            $set: {
              pendingTunnelModification: true,
              'endpointReprovision.state': partialFailState,
              'endpointReprovision.leaseExpiresAt': null,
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
      let partialDoc = await Tunnels.findOneAndUpdate(
        withActivePreparingLeaseFilter({
          ...opBaseFilter,
          'endpointReprovision.state': preparingState,
          'endpointReprovision.deviceB.status': 'pending'
        }, now),
        {
          $set: {
            pendingTunnelModification: true,
            'endpointReprovision.state': partialFailState,
            'endpointReprovision.leaseExpiresAt': null,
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
      if (!partialDoc) {
        partialDoc = await Tunnels.findOne(opBaseFilter);
      }
      return {
        code: 409,
        body: {
          status: partialDoc?.endpointReprovision?.state || partialFailState,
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

    const stillOwnsBeforeB = await assertAndRenewPreparingLease({
      opBaseFilter,
      preparingState,
      side: 'deviceB',
      otherSide: needA ? 'deviceA' : null
    });
    if (!stillOwnsBeforeB) {
      return {
        code: 409,
        body: {
          status: 'lease_expired',
          reprovisioned: false,
          rollbackRequired: jobIds.length > 0,
          operationId,
          ids: jobIds,
          message: 'Preparing lease expired or operation ownership lost before queueing deviceB'
        }
      };
    }

    try {
      if (useDurableOutbox) {
        jobBId = await persistAndEnqueueSideOutbox({
          outboxStore,
          queue: activeQueue,
          intentSpec: intentB,
          username
        });
      } else {
        jobBId = await enqueueSideJob({
          machineId: deviceB.machineId,
          username,
          orgId,
          title: `${actionLabel} tunnel #${tunnel.num} endpoints on ${deviceB.hostname}`,
          tasks: tasksB,
          tunnelId,
          num: tunnel.num,
          operationId,
          tunnelGeneration,
          action,
          side: 'deviceB',
          deviceId: toIdString(deviceB._id),
          cutoverEpoch
        });
      }
      jobIds.push(jobBId);
    } catch (errB) {
      const uncertainBId = errB?.cause?.job?.id != null
        ? String(errB.cause.job.id)
        : (errB?.job?.id != null ? String(errB.job.id) : null);
      const intentPersistedB = useDurableOutbox && errB?.intentPersisted !== false;
      if (uncertainBId) jobIds.push(uncertainBId);
      const now = new Date();
      let partialDoc = await Tunnels.findOneAndUpdate(
        withActivePreparingLeaseFilter({
          ...opBaseFilter,
          'endpointReprovision.state': preparingState,
          'endpointReprovision.deviceB.status': 'pending'
        }, now),
        {
          $set: {
            pendingTunnelModification: true,
            'endpointReprovision.state': partialFailState,
            'endpointReprovision.leaseExpiresAt': null,
            'endpointReprovision.lastError': errB.message,
            'endpointReprovision.updatedAt': now,
            'endpointReprovision.deviceB.jobId': uncertainBId,
            'endpointReprovision.deviceB.status': (uncertainBId || intentPersistedB)
              ? 'enqueue_uncertain'
              : 'enqueue_failed',
            'endpointReprovision.deviceB.error': errB.message,
            'endpointReprovision.deviceB.updatedAt': now
          }
        },
        { new: true }
      );
      if (!partialDoc) {
        partialDoc = await Tunnels.findOneAndUpdate(
          withActivePreparingLeaseFilter({
            ...opBaseFilter,
            'endpointReprovision.state': preparingState
          }, now),
          {
            $set: {
              pendingTunnelModification: true,
              'endpointReprovision.state': partialFailState,
              'endpointReprovision.leaseExpiresAt': null,
              'endpointReprovision.lastError': errB.message,
              'endpointReprovision.updatedAt': now
            }
          },
          { new: true }
        );
        if (!partialDoc) partialDoc = await Tunnels.findOne(opBaseFilter);
      }
      return {
        code: 502,
        body: {
          status: partialDoc?.endpointReprovision?.state || partialFailState,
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
      tunnelGeneration,
      preparingState,
      queuedState,
      failedState,
      sideBUpdate: needB ? { jobId: jobBId, status: 'queued' } : null
    });
  } catch (persistBErr) {
    if (persistBErr.status === 409) {
      return {
        code: 409,
        body: {
          status: 'lease_expired',
          reprovisioned: false,
          rollbackRequired: true,
          operationId,
          ids: jobIds,
          message: persistBErr.message
        }
      };
    }
    // Best-effort fallback to mark failed state without clobbering progressed side B
    try {
      const now = new Date();
      let updatedFallback = null;
      if (needB && jobBId) {
        updatedFallback = await Tunnels.updateOne(
          withActivePreparingLeaseFilter({
            ...opBaseFilter,
            'endpointReprovision.state': preparingState,
            'endpointReprovision.deviceB.status': 'pending'
          }, now),
          {
            $set: {
              pendingTunnelModification: true,
              'endpointReprovision.state': partialFailState,
              'endpointReprovision.leaseExpiresAt': null,
              'endpointReprovision.lastError': persistBErr.message,
              'endpointReprovision.updatedAt': now,
              'endpointReprovision.deviceB.jobId': jobBId,
              'endpointReprovision.deviceB.status': 'enqueue_uncertain',
              'endpointReprovision.deviceB.error': persistBErr.message,
              'endpointReprovision.deviceB.updatedAt': now
            }
          }
        );
      }
      if (!updatedFallback || updatedFallback.matchedCount === 0) {
        await Tunnels.updateOne(
          withActivePreparingLeaseFilter({
            ...opBaseFilter,
            'endpointReprovision.state': preparingState
          }, now),
          {
            $set: {
              pendingTunnelModification: true,
              'endpointReprovision.state': partialFailState,
              'endpointReprovision.leaseExpiresAt': null,
              'endpointReprovision.lastError': persistBErr.message,
              'endpointReprovision.updatedAt': now
            }
          }
        );
      }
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

  const finalOp = finalizedDoc.endpointReprovision;
  const finalState = finalOp?.state;
  const finalSideFailed = [finalOp?.deviceA?.status, finalOp?.deviceB?.status].some(
    s => SIDE_FAILURE_STATUSES.includes(s)
  );
  if (RECOVERABLE_FAILED_STATES.has(finalState) || finalSideFailed) {
    const reportState = RECOVERABLE_FAILED_STATES.has(finalState) ? finalState : failedState;
    logger.warn('Tunnel endpoint reprovision failed during finalization', {
      params: {
        tunnelId,
        orgId,
        num: tunnel.num,
        operationId,
        tunnelGeneration,
        action,
        ids: jobIds,
        state: reportState
      }
    });
    return {
      code: 502,
      body: {
        status: reportState,
        reprovisioned: false,
        rollbackRequired: true,
        operationId,
        ids: jobIds,
        message: finalOp?.lastError ||
          `Tunnel endpoint ${action} failed during finalization`,
        tunnel: sanitizeTunnelSummary(finalizedDoc),
        endpointReprovision: sanitizeReprovisionState(finalOp)
      }
    };
  }

  logger.info('Tunnel endpoint reprovision jobs queued', {
    params: {
      tunnelId,
      orgId,
      num: tunnel.num,
      operationId,
      tunnelGeneration,
      action,
      ids: jobIds,
      state: finalState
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
      endpointReprovision: sanitizeReprovisionState(finalOp)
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

  const tunnel = await loadPopulatedTunnel(tunnelId, orgList);
  if (!tunnel) {
    throw createHttpError(404, 'Tunnel not found or already inactive');
  }

  // Never reconcile or mutate an existing active/failed lock on duplicate/retry POST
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

  const activeConfigs = outboxRuntime.configs || configs;
  const useDurableOutbox = isDurableOutboxEnabled(activeConfigs);
  const producerCutover = await cutoverGuard.assertProducerAdmission({
    mode: useDurableOutbox ? 'fenced' : 'legacy',
    configs: activeConfigs
  });
  const orgId = toIdString(tunnel.org);
  const tunnelGeneration = useDurableOutbox
    ? getAuthoritativeTunnelGeneration(tunnel)
    : getTunnelGeneration(tunnel);
  if (useDurableOutbox && tunnelGeneration === null) {
    throw createHttpError(500, 'Authoritative tunnel has invalid lifecycleGeneration');
  }
  let currentDispatchRevision = null;
  let nextDispatchRevision = null;
  if (useDurableOutbox) {
    currentDispatchRevision = getTunnelDispatchRevision(tunnel);
    if (currentDispatchRevision === null) {
      throw createHttpError(500, 'Authoritative tunnel has invalid dispatchRevision');
    }
    const machineA = tunnel.deviceA?.machineId || '';
    const machineB = tunnel.deviceB?.machineId || '';
    if (!machineA || !machineB || machineA === machineB) {
      throw createHttpError(400, 'Tunnel devices must have distinct non-empty machineIds');
    }
    nextDispatchRevision = currentDispatchRevision + 1;
  }

  const atomicTargetFilter = withGenerationMatch({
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
    pendingTunnelModification: { $ne: true },
    'endpointReprovision.state': { $nin: ACTIVE_REPROVISION_STATES }
  }, tunnelGeneration);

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

  const connections = getConnections();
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
  const lockFilter = useDurableOutbox
    ? withDispatchRevisionMatch(atomicTargetFilter, currentDispatchRevision)
    : atomicTargetFilter;
  const lockSet = {
    lifecycleGeneration: tunnelGeneration,
    ...(useDurableOutbox ? { dispatchRevision: nextDispatchRevision } : {}),
    pendingTunnelModification: true,
    pendingTunnelModificationToken: null,
    endpointReprovision: {
      operationId,
      tunnelGeneration,
      ...(useDurableOutbox ? { revision: nextDispatchRevision } : {}),
      action: 'reprovision',
      state: 'preparing',
      previousUsePrivateEndpoints: prevUsePrivate,
      targetUsePrivateEndpoints: usePrivateEndpoints,
      requestedBy: user?.username || '',
      startedAt: now,
      updatedAt: now,
      leaseExpiresAt: new Date(now.getTime() + PREPARING_LEASE_MS),
      completedAt: null,
      lastError: '',
      deviceA: {
        machineId: tunnel.deviceA.machineId,
        jobId: null,
        status: 'pending',
        error: '',
        updatedAt: now,
        outcomeReceipt: null
      },
      deviceB: {
        machineId: tunnel.deviceB.machineId,
        jobId: null,
        status: 'pending',
        error: '',
        updatedAt: now,
        outcomeReceipt: null
      }
    }
  };

  const lockedTunnel = await Tunnels.findOneAndUpdate(
    lockFilter,
    { $set: lockSet },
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
    tunnelGeneration,
    action: 'reprovision',
    user,
    targetUsePrivateEndpoints: usePrivateEndpoints,
    needA: true,
    needB: true,
    preparingState: 'preparing',
    queuedState: 'queued',
    partialFailState: 'partial_queue_failed',
    priorPendingFlag: false,
    priorEndpointReprovision,
    useDurableOutbox,
    cutoverEpoch: producerCutover.epoch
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

  // Never mutate or reconcile a live preparing operation whose lease is still active
  if (
    tunnel.endpointReprovision &&
    ['preparing', 'rollback_preparing'].includes(tunnel.endpointReprovision.state) &&
    !isPreparingLeaseExpired(tunnel.endpointReprovision)
  ) {
    const activeState = tunnel.endpointReprovision.state;
    throw createHttpError(
      409,
      `Tunnel endpoint operation is currently in progress (state: "${activeState}")`,
      {
        tunnel: sanitizeTunnelSummary(tunnel),
        endpointReprovision: sanitizeReprovisionState(tunnel.endpointReprovision)
      }
    );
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

  const activeConfigs = outboxRuntime.configs || configs;
  const useDurableOutbox = isDurableOutboxEnabled(activeConfigs);
  const producerCutover = await cutoverGuard.assertProducerAdmission({
    mode: useDurableOutbox ? 'fenced' : 'legacy',
    configs: activeConfigs
  });
  const orgId = toIdString(tunnel.org);
  const tunnelGeneration = useDurableOutbox
    ? getAuthoritativeTunnelGeneration(tunnel)
    : getTunnelGeneration(tunnel);
  if (useDurableOutbox && tunnelGeneration === null) {
    throw createHttpError(500, 'Authoritative tunnel has invalid lifecycleGeneration');
  }
  let currentDispatchRevision = null;
  let nextDispatchRevision = null;
  if (useDurableOutbox) {
    currentDispatchRevision = getTunnelDispatchRevision(tunnel);
    if (currentDispatchRevision === null) {
      throw createHttpError(500, 'Authoritative tunnel has invalid dispatchRevision');
    }
    const machineA = tunnel.deviceA?.machineId || '';
    const machineB = tunnel.deviceB?.machineId || '';
    if (!machineA || !machineB || machineA === machineB) {
      throw createHttpError(400, 'Tunnel devices must have distinct non-empty machineIds');
    }
    nextDispatchRevision = currentDispatchRevision + 1;
  }

  const baseTargetFilter = withGenerationMatch({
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
  }, tunnelGeneration);

  let rollbackTarget;
  let needA = true;
  let needB = true;
  let casFilter;
  let priorPendingFlag;

  if (existingOp && RECOVERABLE_FAILED_STATES.has(existingOp.state)) {
    const existingOpGen = getOpGeneration(existingOp);
    if (existingOpGen === null || existingOpGen !== tunnelGeneration) {
      throw createHttpError(
        409,
        'Cannot rollback endpoint reprovision from a mismatched tunnel lifecycle generation'
      );
    }
    rollbackTarget = existingOp.previousUsePrivateEndpoints === true;
    // If deviceB was provably never persisted/queued during partial_queue_failed,
    // only restore deviceA
    if (
      existingOp.state === 'partial_queue_failed' &&
      (existingOp.deviceA?.jobId != null || existingOp.deviceA?.status === 'enqueue_uncertain') &&
      existingOp.deviceB?.jobId == null &&
      ['enqueue_failed', 'not_queued'].includes(existingOp.deviceB?.status)
    ) {
      needA = true;
      needB = false;
    }
    casFilter = withFieldGenerationMatch({
      ...baseTargetFilter,
      'endpointReprovision.operationId': existingOp.operationId,
      'endpointReprovision.state': existingOp.state
    }, 'endpointReprovision.tunnelGeneration', existingOpGen);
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
      pendingTunnelModification: { $ne: true },
      'endpointReprovision.state': { $nin: ACTIVE_REPROVISION_STATES }
    };
    priorPendingFlag = false;
  }

  if (rollbackTarget === true && !getSameReachableLanSubnet(ifcA, ifcB)) {
    throw createHttpError(
      400,
      'Cannot rollback to private endpoints because same-LAN invariants no longer hold'
    );
  }

  const connections = getConnections();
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
  const rollbackLockFilter = useDurableOutbox
    ? withDispatchRevisionMatch(casFilter, currentDispatchRevision)
    : casFilter;
  const rollbackLockSet = {
    lifecycleGeneration: tunnelGeneration,
    ...(useDurableOutbox ? { dispatchRevision: nextDispatchRevision } : {}),
    pendingTunnelModification: true,
    pendingTunnelModificationToken: null,
    endpointReprovision: {
      operationId,
      tunnelGeneration,
      ...(useDurableOutbox ? { revision: nextDispatchRevision } : {}),
      action: 'rollback',
      state: 'rollback_preparing',
      previousUsePrivateEndpoints: rollbackTarget,
      targetUsePrivateEndpoints: rollbackTarget,
      requestedBy: user?.username || '',
      startedAt: now,
      updatedAt: now,
      leaseExpiresAt: new Date(now.getTime() + PREPARING_LEASE_MS),
      completedAt: null,
      lastError: '',
      deviceA: {
        machineId: tunnel.deviceA.machineId,
        jobId: null,
        status: needA ? 'pending' : 'not_required',
        error: '',
        updatedAt: now,
        outcomeReceipt: null
      },
      deviceB: {
        machineId: tunnel.deviceB.machineId,
        jobId: null,
        status: needB ? 'pending' : 'not_required',
        error: '',
        updatedAt: now,
        outcomeReceipt: null
      }
    }
  };

  const lockedTunnel = await Tunnels.findOneAndUpdate(
    rollbackLockFilter,
    { $set: rollbackLockSet },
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
    tunnelGeneration,
    action: 'rollback',
    user,
    targetUsePrivateEndpoints: rollbackTarget,
    needA,
    needB,
    preparingState: 'rollback_preparing',
    queuedState: 'rollback_queued',
    partialFailState: 'rollback_failed',
    priorPendingFlag,
    priorEndpointReprovision,
    useDurableOutbox,
    cutoverEpoch: producerCutover.epoch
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
  const connections = getConnections();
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
  const preparingLeaseExpired = isPreparingLeaseExpired(op);

  const effectiveQueueStateA = (op?.deviceA?.status === 'completed' && queueA.state === 'missing')
    ? 'pruned'
    : queueA.state;
  const effectiveQueueStateB = (op?.deviceB?.status === 'completed' && queueB.state === 'missing')
    ? 'pruned'
    : queueB.state;

  const rollbackRequired = Boolean(
    op && (RECOVERABLE_FAILED_STATES.has(op.state) ||
      preparingLeaseExpired || queueFailedA || queueFailedB)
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
          queueJobState: effectiveQueueStateA,
          jobId: op?.deviceA?.jobId || null
        },
        deviceB: {
          machineId: machineB,
          connected: connectedB,
          dbStatus: op?.deviceB?.status || null,
          queueJobState: effectiveQueueStateB,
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
  ACTIVE_REPROVISION_STATES,
  isDurableOutboxEnabled,
  configureOutboxRuntime,
  resetOutboxRuntime,
  buildSideOutboxIntent,
  startReprovision,
  startRollback,
  getReprovisionStatus,
  reconcileOperationFromQueue,
  finalizeQueuedState,
  tryCommitOperation,
  buildFencedDeliveryId,
  reduceFencedTunnelOutcome,
  handleFencedDispatchOutcome,
  complete,
  error,
  remove,
  validateTargetGuard,
  sanitizeTunnelSummary,
  sanitizeReprovisionState
};
