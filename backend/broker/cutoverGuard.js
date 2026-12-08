// flexiWAN SD-WAN software - flexiEdge, flexiManage.
// For more information go to https://flexiwan.com
// Copyright (C) 2026  flexiWAN Ltd.

'use strict';

const os = require('os');
const crypto = require('crypto');

const SCOPED_REPROVISION_SCOPE = 'tunnelEndpointReprovision';
const CUTOVER_GUARD_VERSION = 1;
const CUTOVER_MODES = Object.freeze({
  LEGACY: 'legacy',
  DRAINING: 'draining',
  FENCED_ONLY: 'fenced_only'
});
const CUTOVER_MODE_RANK = Object.freeze({
  legacy: 0,
  draining: 1,
  fenced_only: 2
});
const ALLOWED_SCOPES = new Set([SCOPED_REPROVISION_SCOPE]);
const ALLOWED_WORKER_ROLES = new Set(['all', 'producer', 'broker']);
const ALLOWED_WORKER_STATUSES = new Set(['active', 'draining', 'stopped']);

const PEM_BLOCK_PATTERN =
  /-----BEGIN [A-Z0-9 ]+-----[\s\S]*?-----END [A-Z0-9 ]+-----/gi;
const JWT_PATTERN = /eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g;
const HEX_SECRET_PATTERN = /[0-9a-f]{32,}/gi;
const UNSAFE_VERIFICATION_METHOD_PATTERN = new RegExp(
  '(registry[\\s_-]*absen|absen[\\s_-]*.*registry|not[\\s_-]*in[\\s_-]*registry|' +
  'missing[\\s_-]*from[\\s_-]*registry|capability[\\s_-]*absen|empty[\\s_-]*kue|' +
  'kue[\\s_-]*empty|expired[\\s_-]*(heartbeat|permit|lease|ttl)|stale[\\s_-]*heartbeat|' +
  'heartbeat[\\s_-]*(timeout|ttl)|worker[\\s_-]*ttl|capability[\\s_-]*ttl|ttl[\\s_-]*expir)',
  'i'
);

function sanitizeMessage (message) {
  return String(message || '')
    .replace(PEM_BLOCK_PATTERN, '[REDACTED_PEM]')
    .replace(JWT_PATTERN, '[REDACTED_JWT]')
    .replace(HEX_SECRET_PATTERN, '[REDACTED_HEX]');
}

function assertSafeOperatorString (
  value,
  fieldName,
  maxLength = 128,
  { ErrorClass = CutoverTransitionError } = {}
) {
  if (typeof value !== 'string') {
    throw new ErrorClass(`${fieldName} must be a non-empty string`, {
      code: 'INVALID_OPERATOR_FIELD',
      status: 400
    });
  }
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLength) {
    throw new ErrorClass(
      `${fieldName} must be a non-empty string up to ${maxLength} characters`,
      { code: 'INVALID_OPERATOR_FIELD', status: 400 }
    );
  }
  if (
    PEM_BLOCK_PATTERN.test(trimmed) ||
    JWT_PATTERN.test(trimmed) ||
    HEX_SECRET_PATTERN.test(trimmed)
  ) {
    PEM_BLOCK_PATTERN.lastIndex = 0;
    JWT_PATTERN.lastIndex = 0;
    HEX_SECRET_PATTERN.lastIndex = 0;
    throw new ErrorClass(`${fieldName} must not contain secret-like values`, {
      code: 'SECRET_LIKE_VALUE_REJECTED',
      status: 400
    });
  }
  PEM_BLOCK_PATTERN.lastIndex = 0;
  JWT_PATTERN.lastIndex = 0;
  HEX_SECRET_PATTERN.lastIndex = 0;
  return trimmed;
}

function normalizeWorkerIdList (
  ids,
  fieldName,
  {
    ErrorClass = CutoverTransitionError,
    code = 'EXPECTED_WORKER_INVENTORY_REQUIRED',
    status = 400
  } = {}
) {
  if (!Array.isArray(ids) || ids.length === 0) {
    throw new ErrorClass(
      `Explicit non-empty ${fieldName} inventory is required`,
      { code, status }
    );
  }
  const normalized = [];
  const seen = new Set();
  for (let i = 0; i < ids.length; i += 1) {
    const safeId = assertSafeOperatorString(ids[i], `${fieldName}[${i}]`, 128, { ErrorClass });
    if (seen.has(safeId)) {
      throw new ErrorClass(
        `Duplicate workerId "${safeId}" in ${fieldName} inventory`,
        { code: 'DUPLICATE_WORKER_INVENTORY', status }
      );
    }
    seen.add(safeId);
    normalized.push(safeId);
  }
  return normalized;
}

function assertDisjointWorkerInventories (
  expectedNewWorkerIds,
  expectedOldWorkerIds,
  { ErrorClass = CutoverTransitionError, status = 409 } = {}
) {
  const newSet = new Set(expectedNewWorkerIds);
  const overlap = expectedOldWorkerIds.filter((id) => newSet.has(id));
  if (overlap.length > 0) {
    throw new ErrorClass(
      `Worker inventory overlap between expected old and new workers (${overlap.join(', ')}); ` +
      'old and new worker inventories must be disjoint',
      { code: 'OVERLAPPING_WORKER_INVENTORY', status }
    );
  }
}

function validateOldWorkerEvidence (
  evidenceList,
  expectedOldWorkerIds,
  { ErrorClass = CutoverTransitionError } = {}
) {
  if (!Array.isArray(evidenceList) || evidenceList.length === 0) {
    throw new ErrorClass(
      'Independent operator evidence (attestation.oldWorkerEvidence) is required for every ' +
      'expected old worker; registry absence alone must never imply termination',
      { code: 'OLD_WORKER_EVIDENCE_INCOMPLETE', status: 409 }
    );
  }

  const expectedSet = new Set(expectedOldWorkerIds);
  const seen = new Set();
  const normalized = [];

  for (let i = 0; i < evidenceList.length; i += 1) {
    const entry = evidenceList[i];
    if (!entry || typeof entry !== 'object') {
      throw new ErrorClass(
        `attestation.oldWorkerEvidence[${i}] must be an object`,
        { code: 'OLD_WORKER_EVIDENCE_INVALID', status: 400 }
      );
    }
    if (
      entry.inferredFromRegistryAbsence === true ||
      entry.inferredFromEmptyKue === true ||
      entry.inferredFromExpiredPermit === true ||
      entry.inferredFromTtlExpiry === true ||
      entry.inferredFromStaleHeartbeat === true
    ) {
      throw new ErrorClass(
        'Refusing fenced_only: old-worker retirement must never be inferred from registry ' +
        'absence, an empty Kue list, TTL expiry, stale heartbeat, or an expired permit',
        { code: 'UNSAFE_QUIESCENCE_INFERENCE_REJECTED', status: 400 }
      );
    }
    const workerId = assertSafeOperatorString(
      entry.workerId,
      `attestation.oldWorkerEvidence[${i}].workerId`,
      128,
      { ErrorClass }
    );
    if (!expectedSet.has(workerId)) {
      throw new ErrorClass(
        `Evidence workerId "${workerId}" is not in expectedOldWorkerIds inventory`,
        { code: 'OLD_WORKER_INVENTORY_MISMATCH', status: 400 }
      );
    }
    if (seen.has(workerId)) {
      throw new ErrorClass(
        `Duplicate oldWorkerEvidence entry for "${workerId}"`,
        { code: 'OLD_WORKER_EVIDENCE_DUPLICATE', status: 400 }
      );
    }
    if (entry.verifiedRetired !== true) {
      throw new ErrorClass(
        `Expected old worker "${workerId}" is not confirmed verifiedRetired=true`,
        { code: 'OLD_WORKER_QUIESCENCE_UNPROVEN', status: 409 }
      );
    }
    const verificationMethod = assertSafeOperatorString(
      entry.verificationMethod,
      `attestation.oldWorkerEvidence[${i}].verificationMethod`,
      128,
      { ErrorClass }
    );
    if (UNSAFE_VERIFICATION_METHOD_PATTERN.test(verificationMethod)) {
      throw new ErrorClass(
        `Refusing unsafe verificationMethod "${verificationMethod}" for "${workerId}": ` +
        'registry absence, empty Kue, or expired heartbeats/permits must never imply termination',
        { code: 'UNSAFE_QUIESCENCE_INFERENCE_REJECTED', status: 400 }
      );
    }
    const evidenceRef = assertSafeOperatorString(
      entry.evidenceRef,
      `attestation.oldWorkerEvidence[${i}].evidenceRef`,
      256,
      { ErrorClass }
    );
    const verifiedDate = entry.verifiedAt ? new Date(entry.verifiedAt) : null;
    if (!verifiedDate || Number.isNaN(verifiedDate.getTime())) {
      throw new ErrorClass(
        `attestation.oldWorkerEvidence[${i}].verifiedAt must be a valid timestamp`,
        { code: 'OLD_WORKER_EVIDENCE_INVALID', status: 400 }
      );
    }
    seen.add(workerId);
    normalized.push({
      workerId,
      verifiedRetired: true,
      verificationMethod,
      evidenceRef,
      verifiedAt: verifiedDate
    });
  }

  const missingEvidence = expectedOldWorkerIds.filter((id) => !seen.has(id));
  if (missingEvidence.length > 0) {
    throw new ErrorClass(
      'Incomplete independent operator evidence for retired old workers; missing verified ' +
      `evidence for: ${missingEvidence.join(', ')} ` +
      '(registry absence alone never proves retirement)',
      { code: 'OLD_WORKER_EVIDENCE_INCOMPLETE', status: 409 }
    );
  }

  return normalized;
}

class CutoverAdmissionError extends Error {
  constructor (message, {
    code = 'CUTOVER_ADMISSION_BLOCKED',
    status = 409,
    cutoverMode = null,
    cutoverEpoch = null,
    phase = null,
    sentTaskCount = 0
  } = {}) {
    super(sanitizeMessage(message));
    this.name = 'CutoverAdmissionError';
    this.code = code;
    this.status = status;
    this.cutoverBlocked = true;
    this.cutoverMode = cutoverMode;
    this.cutoverEpoch = cutoverEpoch;
    this.phase = phase;
    this.sentTaskCount = sentTaskCount;
    this.intentPersisted = false;
    this.job = null;
  }
}

class CutoverTransitionError extends Error {
  constructor (message, {
    code = 'CUTOVER_TRANSITION_REJECTED',
    status = 409
  } = {}) {
    super(sanitizeMessage(message));
    this.name = 'CutoverTransitionError';
    this.code = code;
    this.status = status;
  }
}

class CutoverCompatibilityError extends Error {
  constructor (message, {
    code = 'CUTOVER_COMPATIBILITY_FAILED',
    status = 503,
    details = null
  } = {}) {
    super(sanitizeMessage(message));
    this.name = 'CutoverCompatibilityError';
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

const DEFAULT_WORKER_ID =
  `${os.hostname()}:${process.pid}:${crypto.randomBytes(6).toString('hex')}`;

const runtime = {
  cutoverStore: null,
  markerStore: null,
  workerStore: null,
  configs: null,
  workerId: DEFAULT_WORKER_ID,
  workerRole: 'all',
  supportsCutoverGuard: true,
  guardVersion: CUTOVER_GUARD_VERSION
};

// Monotonic per-process high-water mark: once a process observes epoch >= 1 (draining/fenced_only),
// flipping BROKER_CUTOVER_GUARD_ENABLED back OFF in-process can NEVER revert to legacy dispatch.
const highWaterByScope = new Map();
const markerHighWaterByScope = new Map();
// Tracks the most recent validated startup compatibility result per scope.
// NEVER caches an absent/uninitialized record, and ensureStartupCompatibilityValidated()
// always re-verifies durable cutover state + monotonic marker live rather than trusting
// an indefinitely cached legacy verdict.
const startupCompatibilityByScope = new Map();
// Tracks live per-process worker capability lifecycle health (heartbeat liveness/draining/stopped)
// for fail-closed broker job admission when cutover guard lifecycle is active.
const workerLifecycleHealthByScope = new Map();

function configureRuntime ({
  cutoverStore = null,
  markerStore = null,
  workerStore = null,
  configs = null,
  workerId = DEFAULT_WORKER_ID,
  workerRole = 'all',
  supportsCutoverGuard = true,
  guardVersion = CUTOVER_GUARD_VERSION
} = {}) {
  runtime.cutoverStore = cutoverStore;
  runtime.markerStore = markerStore;
  runtime.workerStore = workerStore;
  runtime.configs = configs;
  runtime.workerId = workerId || DEFAULT_WORKER_ID;
  runtime.workerRole = workerRole || 'all';
  runtime.supportsCutoverGuard = supportsCutoverGuard !== false;
  runtime.guardVersion = Number.isInteger(guardVersion) ? guardVersion : CUTOVER_GUARD_VERSION;
}

function resetRuntime () {
  runtime.cutoverStore = null;
  runtime.markerStore = null;
  runtime.workerStore = null;
  runtime.configs = null;
  runtime.workerId = DEFAULT_WORKER_ID;
  runtime.workerRole = 'all';
  runtime.supportsCutoverGuard = true;
  runtime.guardVersion = CUTOVER_GUARD_VERSION;
  highWaterByScope.clear();
  markerHighWaterByScope.clear();
  startupCompatibilityByScope.clear();
  workerLifecycleHealthByScope.clear();
}

function resolveConfigs (configsObj) {
  if (configsObj && typeof configsObj.get === 'function') return configsObj;
  if (runtime.configs && typeof runtime.configs.get === 'function') return runtime.configs;
  return require('../configs')();
}

function getCutoverStore (override = null) {
  if (override) return override;
  if (runtime.cutoverStore) return runtime.cutoverStore;
  return require('../models/dispatchCutoverState').DispatchCutoverState;
}

function getMarkerStore (override = null) {
  if (override) return override;
  if (runtime.markerStore) return runtime.markerStore;
  return require('../models/dispatchCutoverState').DispatchCutoverMarker;
}

function getWorkerStore (override = null) {
  if (override) return override;
  if (runtime.workerStore) return runtime.workerStore;
  return require('../models/dispatchCutoverState').DispatchWorkerCapability;
}

function assertValidScope (scope) {
  if (!ALLOWED_SCOPES.has(scope)) {
    throw new CutoverAdmissionError(`Unsupported cutover scope: ${scope}`, {
      code: 'INVALID_CUTOVER_SCOPE',
      status: 400
    });
  }
}

function isCutoverGuardFlagEnabled (configsObj = null) {
  const cfg = resolveConfigs(configsObj);
  if (!cfg || typeof cfg.get !== 'function') return false;
  return cfg.get('brokerCutoverGuardEnabled', 'boolean') === true;
}

function isFencedOutboxFlagsEnabled (configsObj = null) {
  const cfg = resolveConfigs(configsObj);
  if (!cfg || typeof cfg.get !== 'function') return false;
  return (
    cfg.get('brokerPreDispatchFenceEnabled', 'boolean') === true &&
    cfg.get('brokerOutboxRelayEnabled', 'boolean') === true
  );
}

function getObservedHighWater (scope = SCOPED_REPROVISION_SCOPE) {
  const entry = highWaterByScope.get(scope);
  return entry ? { ...entry } : null;
}

function isStartupCompatibilityValidated (scope = SCOPED_REPROVISION_SCOPE) {
  return startupCompatibilityByScope.has(scope);
}

function getWorkerLifecycleHealth (scope = SCOPED_REPROVISION_SCOPE) {
  const entry = workerLifecycleHealthByScope.get(scope);
  return entry ? { ...entry } : null;
}

function setWorkerLifecycleHealth (scope = SCOPED_REPROVISION_SCOPE, state = null) {
  assertValidScope(scope);
  if (!state) {
    workerLifecycleHealthByScope.delete(scope);
    return null;
  }
  const prev = workerLifecycleHealthByScope.get(scope) || {};
  const next = { ...prev, ...state };
  workerLifecycleHealthByScope.set(scope, next);
  return { ...next };
}

function clearWorkerLifecycleHealth (scope = SCOPED_REPROVISION_SCOPE) {
  workerLifecycleHealthByScope.delete(scope);
}

function assertWorkerHeartbeatHealthy ({
  configs = null,
  scope = SCOPED_REPROVISION_SCOPE,
  now = new Date(),
  operation = 'broker work'
} = {}) {
  assertValidScope(scope);
  const cfg = resolveConfigs(configs);
  if (!isCutoverGuardEngaged(cfg, scope)) {
    return { checked: false, healthy: true };
  }
  const health = workerLifecycleHealthByScope.get(scope);
  if (!health || health.active !== true) {
    return { checked: false, healthy: true };
  }
  const throwHealthError = (message, opts) => {
    const err = new CutoverCompatibilityError(message, opts);
    err.healthGateBlocked = true;
    throw err;
  };
  if (health.stopped === true) {
    throwHealthError(
      `Refusing ${operation} for "${scope}": worker "${health.workerId}" is stopped`,
      { code: 'WORKER_ALREADY_STOPPED', status: 503, details: { scope, workerId: health.workerId } }
    );
  }
  if (health.requiresOperatorReview === true) {
    const errCode = health.lastErrorCode || 'WORKER_STOP_REQUIRES_OPERATOR_REVIEW';
    const errDetail = health.lastErrorMessage || 'shutdown drain incomplete';
    throwHealthError(
      `Refusing ${operation} for "${scope}": worker "${health.workerId}" requires operator ` +
      `review (${errDetail}); failing closed`,
      {
        code: errCode,
        status: 503,
        details: {
          scope,
          workerId: health.workerId,
          requiresOperatorReview: true,
          lastErrorCode: errCode
        }
      }
    );
  }
  if (health.draining === true) {
    throwHealthError(
      `Refusing ${operation} for "${scope}": worker "${health.workerId}" is draining for shutdown`,
      { code: 'WORKER_SHUTTING_DOWN', status: 503, details: { scope, workerId: health.workerId } }
    );
  }
  if (health.registered !== true) {
    throwHealthError(
      `Refusing ${operation} for "${scope}": worker capability is not yet registered`,
      {
        code: 'WORKER_CAPABILITY_NOT_REGISTERED',
        status: 503,
        details: { scope, workerId: health.workerId }
      }
    );
  }
  if (health.monotonicViolation === true) {
    throwHealthError(
      `Refusing ${operation} for "${scope}": monotonic cutover violation observed during ` +
      `worker capability heartbeat (${health.lastErrorMessage || 'epoch regression'})`,
      {
        code: 'CUTOVER_MONOTONICITY_VIOLATION',
        status: 503,
        details: { scope, workerId: health.workerId, lastErrorCode: health.lastErrorCode }
      }
    );
  }
  if (health.healthy !== true) {
    const errDetail = health.lastErrorMessage || 'heartbeat failed';
    throwHealthError(
      `Refusing ${operation} for "${scope}": worker DB heartbeat lost ` +
      `(${errDetail}); failing closed`,
      {
        code: 'WORKER_HEARTBEAT_LOST',
        status: 503,
        details: {
          scope,
          workerId: health.workerId,
          consecutiveFailures: health.consecutiveFailures || 1,
          lastErrorCode: health.lastErrorCode || null
        }
      }
    );
  }
  const nowMs = now instanceof Date ? now.getTime() : Number(now);
  const timeoutMs = Number.isFinite(health.heartbeatTimeoutMs) && health.heartbeatTimeoutMs > 0
    ? health.heartbeatTimeoutMs
    : 30000;
  const lastAckMs = health.lastSuccessfulHeartbeatAt;
  if (!Number.isFinite(lastAckMs) || (nowMs - lastAckMs) > timeoutMs) {
    health.healthy = false;
    health.lastErrorCode = 'WORKER_HEARTBEAT_STALE';
    health.lastErrorMessage = `Last DB heartbeat exceeded timeout (${timeoutMs}ms)`;
    throwHealthError(
      `Refusing ${operation} for "${scope}": worker DB heartbeat is stale ` +
      `(ageMs=${Number.isFinite(lastAckMs) ? nowMs - lastAckMs : 'unknown'}, ` +
      `timeoutMs=${timeoutMs}); failing closed`,
      {
        code: 'WORKER_HEARTBEAT_STALE',
        status: 503,
        details: {
          scope,
          workerId: health.workerId,
          ageMs: Number.isFinite(lastAckMs) ? nowMs - lastAckMs : null,
          heartbeatTimeoutMs: timeoutMs
        }
      }
    );
  }
  return {
    checked: true,
    healthy: true,
    workerId: health.workerId,
    observedMode: health.observedMode,
    observedEpoch: health.observedEpoch,
    heartbeatSeq: health.heartbeatSeq
  };
}

function isCutoverGuardEngaged (configsObj = null, scope = SCOPED_REPROVISION_SCOPE) {
  if (isCutoverGuardFlagEnabled(configsObj)) return true;
  const hw = highWaterByScope.get(scope);
  return Boolean(hw && (hw.epoch > 0 || hw.rank > 0));
}

function hasMalformedOrFencedIndicator (job) {
  if (!job || typeof job !== 'object') return false;
  const data = job.data;
  if (!data || typeof data !== 'object') return false;
  const msg = data.message;
  const resp = data.response;
  if (msg && typeof msg === 'object' && Object.prototype.hasOwnProperty.call(msg, 'fence')) {
    return true;
  }
  if (resp && typeof resp === 'object') {
    if (resp.method === 'fencedOutbox') return true;
    if (resp.data && typeof resp.data === 'object' && resp.data.fencedOutbox === true) {
      return true;
    }
  }
  return false;
}

function isScopedLegacyReprovisionJob (job) {
  if (!job || typeof job !== 'object') return false;
  if (hasMalformedOrFencedIndicator(job)) return false;
  return Boolean(
    job.data &&
    typeof job.data === 'object' &&
    job.data.response &&
    typeof job.data.response === 'object' &&
    job.data.response.method === SCOPED_REPROVISION_SCOPE
  );
}

function isScopedFencedReprovisionFence (fence) {
  return Boolean(
    fence &&
    typeof fence === 'object' &&
    fence.entityType === 'tunnel' &&
    (fence.action === 'reprovision' || fence.action === 'rollback')
  );
}

function isValidQuiescenceGate (gate, currentEpoch) {
  if (!gate || typeof gate !== 'object') return false;
  if (gate.attested !== true) return false;
  if (gate.oldWorkersTerminatedConfirmed !== true) return false;
  if (gate.kueDrainVerifiedConfirmed !== true) return false;
  if (gate.operatorEvidenceUnverifiableByDb === false) return false;
  if (typeof gate.attestedBy !== 'string' || !gate.attestedBy.trim()) return false;
  if (typeof gate.attestationTicket !== 'string' || !gate.attestationTicket.trim()) return false;
  if (!Number.isInteger(gate.drainingEpoch) || gate.drainingEpoch < 1) return false;
  if (!Number.isInteger(currentEpoch) || gate.drainingEpoch >= currentEpoch) return false;
  const attestedDate = gate.attestedAt ? new Date(gate.attestedAt) : null;
  if (!attestedDate || Number.isNaN(attestedDate.getTime())) return false;
  try {
    const newIds = normalizeWorkerIdList(gate.expectedNewWorkerIds, 'expectedNewWorkerIds');
    const oldIds = normalizeWorkerIdList(gate.expectedOldWorkerIds, 'expectedOldWorkerIds');
    assertDisjointWorkerInventories(newIds, oldIds);
    validateOldWorkerEvidence(gate.oldWorkerEvidence, oldIds);
  } catch {
    return false;
  }
  return true;
}

function cloneQuiescenceGate (gate) {
  if (!gate || typeof gate !== 'object') return null;
  return {
    ...gate,
    expectedNewWorkerIds: Array.isArray(gate.expectedNewWorkerIds)
      ? [...gate.expectedNewWorkerIds]
      : [],
    expectedOldWorkerIds: Array.isArray(gate.expectedOldWorkerIds)
      ? [...gate.expectedOldWorkerIds]
      : [],
    oldWorkerEvidence: Array.isArray(gate.oldWorkerEvidence)
      ? gate.oldWorkerEvidence.map((item) => ({ ...item }))
      : []
  };
}

function validateCutoverRecord (doc, scope = SCOPED_REPROVISION_SCOPE, {
  updateHighWater = true
} = {}) {
  assertValidScope(scope);
  if (!doc || typeof doc !== 'object') {
    throw new CutoverAdmissionError(
      `Cutover state for scope "${scope}" is missing or invalid; failing closed`,
      { code: 'CUTOVER_STATE_INVALID', status: 503 }
    );
  }
  if (doc.scope !== scope) {
    throw new CutoverAdmissionError(
      `Cutover state scope mismatch: expected "${scope}", found "${doc.scope}"`,
      { code: 'CUTOVER_STATE_INVALID', status: 503 }
    );
  }
  if (!Object.prototype.hasOwnProperty.call(CUTOVER_MODE_RANK, doc.mode)) {
    throw new CutoverAdmissionError(
      `Cutover state has unknown mode "${doc.mode}"; failing closed`,
      { code: 'CUTOVER_STATE_INVALID', status: 503 }
    );
  }
  if (!Number.isInteger(doc.epoch) || doc.epoch < 0) {
    throw new CutoverAdmissionError(
      `Cutover state has invalid epoch "${doc.epoch}"; failing closed`,
      { code: 'CUTOVER_STATE_INVALID', status: 503 }
    );
  }
  const minGuardVersion = doc.minGuardVersion == null ? CUTOVER_GUARD_VERSION : doc.minGuardVersion;
  if (!Number.isInteger(minGuardVersion) || minGuardVersion < 1) {
    throw new CutoverAdmissionError(
      `Cutover state has invalid minGuardVersion "${minGuardVersion}"; failing closed`,
      { code: 'CUTOVER_STATE_INVALID', status: 503 }
    );
  }
  if (doc.mode === CUTOVER_MODES.LEGACY && doc.epoch !== 0) {
    throw new CutoverAdmissionError(
      `Cutover state mode "legacy" requires epoch=0, found epoch=${doc.epoch}`,
      { code: 'CUTOVER_STATE_INVALID', status: 503 }
    );
  }
  if (doc.mode === CUTOVER_MODES.DRAINING && doc.epoch < 1) {
    throw new CutoverAdmissionError(
      `Cutover state mode "draining" requires epoch>=1, found epoch=${doc.epoch}`,
      { code: 'CUTOVER_STATE_INVALID', status: 503 }
    );
  }
  if (doc.mode === CUTOVER_MODES.FENCED_ONLY) {
    if (doc.epoch < 2) {
      throw new CutoverAdmissionError(
        `Cutover state mode "fenced_only" requires epoch>=2, found epoch=${doc.epoch}`,
        { code: 'CUTOVER_STATE_INVALID', status: 503 }
      );
    }
    if (!isValidQuiescenceGate(doc.quiescenceGate, doc.epoch)) {
      throw new CutoverAdmissionError(
        'Cutover state "fenced_only" is missing a valid quiescence/drain attestation gate',
        {
          code: 'CUTOVER_QUIESCENCE_GATE_INVALID',
          status: 503,
          cutoverMode: doc.mode,
          cutoverEpoch: doc.epoch
        }
      );
    }
  }

  const rank = CUTOVER_MODE_RANK[doc.mode];
  const prev = highWaterByScope.get(scope);
  if (prev && (doc.epoch < prev.epoch || rank < prev.rank)) {
    throw new CutoverAdmissionError(
      `Monotonic cutover violation for "${scope}": durable state ` +
      `(${doc.mode}, epoch=${doc.epoch}) regressed below observed ` +
      `(${prev.mode}, epoch=${prev.epoch})`,
      {
        code: 'CUTOVER_MONOTONICITY_VIOLATION',
        status: 503,
        cutoverMode: prev.mode,
        cutoverEpoch: prev.epoch
      }
    );
  }

  if (updateHighWater) {
    if (!prev || doc.epoch > prev.epoch || rank > prev.rank) {
      highWaterByScope.set(scope, { mode: doc.mode, epoch: doc.epoch, rank });
    }
  }

  return {
    scope: doc.scope,
    mode: doc.mode,
    epoch: doc.epoch,
    rank,
    minGuardVersion,
    quiescenceGate: cloneQuiescenceGate(doc.quiescenceGate)
  };
}

function validateMarkerRecord (doc, scope = SCOPED_REPROVISION_SCOPE, {
  updateHighWater = true
} = {}) {
  assertValidScope(scope);
  if (!doc || typeof doc !== 'object') {
    throw new CutoverAdmissionError(
      `Durable monotonic cutover marker for "${scope}" is invalid; failing closed`,
      { code: 'CUTOVER_MARKER_INVALID', status: 503 }
    );
  }
  if (doc.scope !== scope) {
    throw new CutoverAdmissionError(
      `Durable monotonic cutover marker scope mismatch: expected "${scope}", found "${doc.scope}"`,
      { code: 'CUTOVER_MARKER_INVALID', status: 503 }
    );
  }
  if (!Object.prototype.hasOwnProperty.call(CUTOVER_MODE_RANK, doc.highestMode)) {
    throw new CutoverAdmissionError(
      `Durable monotonic cutover marker has unknown highestMode "${doc.highestMode}"; ` +
      'failing closed',
      { code: 'CUTOVER_MARKER_INVALID', status: 503 }
    );
  }
  if (!Number.isInteger(doc.highestEpoch) || doc.highestEpoch < 0) {
    throw new CutoverAdmissionError(
      `Durable monotonic cutover marker has invalid highestEpoch "${doc.highestEpoch}"; ` +
      'failing closed',
      { code: 'CUTOVER_MARKER_INVALID', status: 503 }
    );
  }
  const expectedRank = CUTOVER_MODE_RANK[doc.highestMode];
  if (doc.highestRank !== expectedRank) {
    throw new CutoverAdmissionError(
      `Durable monotonic cutover marker highestRank (${doc.highestRank}) does not match ` +
      `highestMode "${doc.highestMode}" (expected ${expectedRank}); failing closed`,
      { code: 'CUTOVER_MARKER_INVALID', status: 503 }
    );
  }
  if (doc.baselineInitialized !== true) {
    throw new CutoverAdmissionError(
      `Durable monotonic cutover marker for "${scope}" must have baselineInitialized=true`,
      { code: 'CUTOVER_MARKER_INVALID', status: 503 }
    );
  }
  if (doc.highestMode === CUTOVER_MODES.LEGACY && doc.highestEpoch !== 0) {
    throw new CutoverAdmissionError(
      `Durable cutover marker mode "legacy" requires highestEpoch=0, found ${doc.highestEpoch}`,
      { code: 'CUTOVER_MARKER_INVALID', status: 503 }
    );
  }
  if (doc.highestMode === CUTOVER_MODES.DRAINING && doc.highestEpoch < 1) {
    throw new CutoverAdmissionError(
      `Durable cutover marker mode "draining" requires highestEpoch>=1, found ${doc.highestEpoch}`,
      { code: 'CUTOVER_MARKER_INVALID', status: 503 }
    );
  }
  if (doc.highestMode === CUTOVER_MODES.FENCED_ONLY && doc.highestEpoch < 2) {
    throw new CutoverAdmissionError(
      'Durable cutover marker mode "fenced_only" requires highestEpoch>=2, ' +
      `found ${doc.highestEpoch}`,
      { code: 'CUTOVER_MARKER_INVALID', status: 503 }
    );
  }

  const prevMarker = markerHighWaterByScope.get(scope);
  if (prevMarker && (doc.highestEpoch < prevMarker.epoch || doc.highestRank < prevMarker.rank)) {
    throw new CutoverAdmissionError(
      `Monotonic cutover violation for "${scope}": durable marker ` +
      `(${doc.highestMode}, epoch=${doc.highestEpoch}) regressed below observed marker ` +
      `(${prevMarker.mode}, epoch=${prevMarker.epoch})`,
      {
        code: 'CUTOVER_MONOTONICITY_VIOLATION',
        status: 503,
        cutoverMode: prevMarker.mode,
        cutoverEpoch: prevMarker.epoch
      }
    );
  }

  if (updateHighWater) {
    if (!prevMarker || doc.highestEpoch > prevMarker.epoch || doc.highestRank > prevMarker.rank) {
      markerHighWaterByScope.set(scope, {
        mode: doc.highestMode,
        epoch: doc.highestEpoch,
        rank: doc.highestRank
      });
    }
    const prev = highWaterByScope.get(scope);
    if (!prev || doc.highestEpoch > prev.epoch || doc.highestRank > prev.rank) {
      highWaterByScope.set(scope, {
        mode: doc.highestMode,
        epoch: doc.highestEpoch,
        rank: doc.highestRank
      });
    }
  }

  return {
    scope: doc.scope,
    highestMode: doc.highestMode,
    highestEpoch: doc.highestEpoch,
    highestRank: doc.highestRank,
    baselineInitialized: true
  };
}

async function readCutoverMarker ({
  markerStore = null,
  scope = SCOPED_REPROVISION_SCOPE,
  updateHighWater = true,
  session = null,
  primaryMajority = false
} = {}) {
  assertValidScope(scope);
  const store = getMarkerStore(markerStore);
  if (!store || typeof store.findOne !== 'function') {
    throw new CutoverAdmissionError('Durable cutover marker store with findOne() is required', {
      code: 'CUTOVER_MARKER_STORE_UNAVAILABLE',
      status: 503
    });
  }

  let doc;
  try {
    doc = await findOneRecord(store, { scope }, { session, primaryMajority });
  } catch (err) {
    const errMsg = err && err.message ? err.message : err;
    throw new CutoverAdmissionError(
      `Failed to read durable monotonic cutover marker for "${scope}": ${errMsg}`,
      { code: 'CUTOVER_MARKER_READ_ERROR', status: 503 }
    );
  }

  if (!doc) return null;
  return validateMarkerRecord(doc, scope, { updateHighWater });
}

async function advanceDurableMarker ({
  markerStore = null,
  scope = SCOPED_REPROVISION_SCOPE,
  mode,
  epoch,
  updatedBy = '',
  reason = '',
  now = new Date()
} = {}) {
  assertValidScope(scope);
  const rank = CUTOVER_MODE_RANK[mode];
  const store = getMarkerStore(markerStore);
  if (!store || typeof store.findOne !== 'function') {
    throw new CutoverTransitionError('Durable cutover marker store is required', {
      code: 'CUTOVER_MARKER_STORE_UNAVAILABLE',
      status: 503
    });
  }

  const existing = await readCutoverMarker({ markerStore: store, scope, updateHighWater: true });
  if (existing) {
    if (existing.highestEpoch > epoch || existing.highestRank > rank) {
      throw new CutoverTransitionError(
        `Refusing non-monotonic cutover marker update for "${scope}": durable marker is already ` +
        `${existing.highestMode} (epoch=${existing.highestEpoch}), cannot regress to ` +
        `${mode} (epoch=${epoch})`,
        { code: 'CUTOVER_MONOTONICITY_MARKER_VIOLATION', status: 409 }
      );
    }
    if (existing.highestEpoch === epoch && existing.highestRank === rank) {
      return existing;
    }
    if (typeof store.findOneAndUpdate !== 'function') {
      throw new CutoverTransitionError(
        'Durable cutover marker store with findOneAndUpdate() is required',
        { code: 'CUTOVER_MARKER_STORE_UNAVAILABLE', status: 503 }
      );
    }
    const updated = await store.findOneAndUpdate(
      { scope, highestEpoch: { $lte: epoch }, highestRank: { $lte: rank } },
      {
        $set: {
          highestMode: mode,
          highestEpoch: epoch,
          highestRank: rank,
          baselineInitialized: true,
          lastAdvancedAt: epoch > 0 ? now : null,
          updatedBy,
          lastTransitionReason: reason,
          updatedAt: now
        }
      },
      { new: true }
    );
    if (!updated) {
      const latest = await readCutoverMarker({ markerStore: store, scope, updateHighWater: true });
      if (!latest) {
        throw new CutoverTransitionError(
          `Durable monotonic cutover marker for "${scope}" disappeared during transition`,
          { code: 'CUTOVER_MARKER_MISSING', status: 503 }
        );
      }
      if (latest.highestEpoch > epoch || latest.highestRank > rank) {
        throw new CutoverTransitionError(
          `Monotonic cutover marker conflict for "${scope}": durable marker advanced to ` +
          `${latest.highestMode} (epoch=${latest.highestEpoch})`,
          { code: 'CUTOVER_MONOTONICITY_MARKER_VIOLATION', status: 409 }
        );
      }
      return latest;
    }
    return validateMarkerRecord(updated, scope, { updateHighWater: true });
  }

  const markerDoc = {
    scope,
    highestMode: mode,
    highestEpoch: epoch,
    highestRank: rank,
    baselineInitialized: true,
    baselineInitializedAt: now,
    lastAdvancedAt: epoch > 0 ? now : null,
    updatedBy,
    lastTransitionReason: reason,
    updatedAt: now
  };
  try {
    if (typeof store.create === 'function') {
      const created = await store.create(markerDoc);
      return validateMarkerRecord(created, scope, { updateHighWater: true });
    }
    if (typeof store.findOneAndUpdate === 'function') {
      const created = await store.findOneAndUpdate(
        { scope },
        { $setOnInsert: markerDoc },
        { upsert: true, new: true }
      );
      return validateMarkerRecord(created, scope, { updateHighWater: true });
    }
    throw new CutoverTransitionError(
      'Durable cutover marker store requires create() or findOneAndUpdate()',
      { code: 'CUTOVER_MARKER_STORE_UNAVAILABLE', status: 503 }
    );
  } catch (err) {
    if (err && err.code === 11000) {
      const concurrent = await readCutoverMarker({
        markerStore: store,
        scope,
        updateHighWater: true
      });
      if (concurrent) {
        if (concurrent.highestEpoch > epoch || concurrent.highestRank > rank) {
          throw new CutoverTransitionError(
            `Refusing non-monotonic marker init for "${scope}": durable marker is already ` +
            `${concurrent.highestMode} (epoch=${concurrent.highestEpoch})`,
            { code: 'CUTOVER_MONOTONICITY_MARKER_VIOLATION', status: 409 }
          );
        }
        if (concurrent.highestEpoch < epoch || concurrent.highestRank < rank) {
          return advanceDurableMarker({
            markerStore: store,
            scope,
            mode,
            epoch,
            updatedBy,
            reason,
            now
          });
        }
        return concurrent;
      }
    }
    throw err;
  }
}

/**
 * Reads durable cutover state and cross-checks it against the independent durable monotonic
 * marker (`DispatchCutoverMarker`) and worker registry.
 *
 * SAFE PRE-CUTOVER BASELINE PROTOCOL (FAIL CLOSED ON MISSING RECORD):
 * - NEVER treats a missing `DispatchCutoverState` record as proof of a pristine legacy
 *   deployment, because deletion or partial backup restore of an advanced `draining` /
 *   `fenced_only` deployment also produces a missing record.
 * - Existing legacy deployments MUST establish an explicit durable baseline via
 *   `initializeCutoverState` (`mode: 'legacy', epoch: 0` + `DispatchCutoverMarker`
 *   `highestEpoch: 0, baselineInitialized: true`) before running guard-aware binaries.
 * - Cross-checking against `DispatchCutoverMarker` detects deletion of `DispatchCutoverState`
 *   alone, deletion of `DispatchCutoverMarker` alone, and partial restore/downgrade of
 *   `DispatchCutoverState` back to `legacy (epoch 0)` after cutover has advanced.
 */
async function readCutoverState ({
  cutoverStore = null,
  markerStore = null,
  workerStore = null,
  scope = SCOPED_REPROVISION_SCOPE,
  updateHighWater = true
} = {}) {
  assertValidScope(scope);
  const store = getCutoverStore(cutoverStore);
  if (!store || typeof store.findOne !== 'function') {
    throw new CutoverAdmissionError('Durable cutover store with findOne() is required', {
      code: 'CUTOVER_STORE_UNAVAILABLE',
      status: 503
    });
  }

  const statePromise = Promise.resolve().then(() => store.findOne({ scope })).catch((err) => {
    const errMsg = err && err.message ? err.message : err;
    throw new CutoverAdmissionError(
      `Failed to read durable cutover state for "${scope}": ${errMsg}`,
      { code: 'CUTOVER_STATE_READ_ERROR', status: 503 }
    );
  });
  const markerPromise = readCutoverMarker({ markerStore, scope, updateHighWater: false });
  const [doc, marker] = await Promise.all([statePromise, markerPromise]);

  if (!doc) {
    const prev = highWaterByScope.get(scope);
    if (marker && (marker.highestEpoch > 0 || marker.highestRank > 0)) {
      if (!prev || marker.highestEpoch > prev.epoch || marker.highestRank > prev.rank) {
        highWaterByScope.set(scope, {
          mode: marker.highestMode,
          epoch: marker.highestEpoch,
          rank: marker.highestRank
        });
      }
      throw new CutoverAdmissionError(
        `Durable cutover state for "${scope}" is missing after durable monotonic marker ` +
        `advanced to ${marker.highestMode} (epoch=${marker.highestEpoch}); failing closed`,
        {
          code: 'CUTOVER_STATE_MISSING_AFTER_ADVANCE',
          status: 503,
          cutoverMode: marker.highestMode,
          cutoverEpoch: marker.highestEpoch
        }
      );
    }
    if (prev && (prev.epoch > 0 || prev.rank > 0)) {
      throw new CutoverAdmissionError(
        `Durable cutover state for "${scope}" disappeared after advancing to ` +
        `${prev.mode} (epoch=${prev.epoch}); failing closed`,
        {
          code: 'CUTOVER_STATE_MISSING_AFTER_ADVANCE',
          status: 503,
          cutoverMode: prev.mode,
          cutoverEpoch: prev.epoch
        }
      );
    }
    if (marker) {
      throw new CutoverAdmissionError(
        `Durable cutover state for "${scope}" is missing after baseline initialization ` +
        '(durable monotonic marker exists); refusing to assume legacy state after possible ' +
        'deletion or partial restore',
        { code: 'CUTOVER_STATE_MISSING_AFTER_INIT', status: 503 }
      );
    }

    const wStore = getWorkerStore(workerStore);
    let workers;
    try {
      workers = await queryWorkers(wStore, { scope });
    } catch (err) {
      throw new CutoverAdmissionError(
        'Failed to read worker capability registry while checking missing cutover baseline: ' +
        `${err && err.message ? err.message : err}`,
        { code: 'WORKER_REGISTRY_READ_ERROR', status: 503 }
      );
    }
    if (Array.isArray(workers) && workers.length > 0) {
      throw new CutoverAdmissionError(
        `Durable cutover state for "${scope}" is missing while ${workers.length} ` +
        'DispatchWorkerCapability record(s) exist; failing closed rather than guessing legacy',
        { code: 'CUTOVER_STATE_MISSING_WITH_WORKER_RECORDS', status: 503 }
      );
    }

    throw new CutoverAdmissionError(
      `Durable cutover baseline for "${scope}" is not initialized (missing/uninitialized); ` +
      'refusing to assume pristine legacy state because deletion or partial backup restore ' +
      'cannot be distinguished from an uninitialized database. Run explicit baseline ' +
      'initialization (initializeCutoverState) first',
      { code: 'CUTOVER_BASELINE_UNINITIALIZED', status: 503 }
    );
  }

  const validated = validateCutoverRecord(doc, scope, { updateHighWater: false });

  if (!marker) {
    throw new CutoverAdmissionError(
      `Durable monotonic cutover marker for "${scope}" is missing while DispatchCutoverState ` +
      `is ${validated.mode} (epoch=${validated.epoch}); failing closed`,
      {
        code: 'CUTOVER_MARKER_MISSING',
        status: 503,
        cutoverMode: validated.mode,
        cutoverEpoch: validated.epoch
      }
    );
  }

  if (validated.epoch < marker.highestEpoch || validated.rank < marker.highestRank) {
    const prev = highWaterByScope.get(scope);
    if (!prev || marker.highestEpoch > prev.epoch || marker.highestRank > prev.rank) {
      highWaterByScope.set(scope, {
        mode: marker.highestMode,
        epoch: marker.highestEpoch,
        rank: marker.highestRank
      });
    }
    throw new CutoverAdmissionError(
      `Monotonic cutover marker violation for "${scope}": DispatchCutoverState ` +
      `(${validated.mode}, epoch=${validated.epoch}) regressed below durable marker ` +
      `(${marker.highestMode}, epoch=${marker.highestEpoch}); failing closed`,
      {
        code: 'CUTOVER_MONOTONICITY_MARKER_VIOLATION',
        status: 503,
        cutoverMode: marker.highestMode,
        cutoverEpoch: marker.highestEpoch
      }
    );
  }

  if (updateHighWater) {
    const prevMarker = markerHighWaterByScope.get(scope);
    if (
      !prevMarker ||
      marker.highestEpoch > prevMarker.epoch ||
      marker.highestRank > prevMarker.rank
    ) {
      markerHighWaterByScope.set(scope, {
        mode: marker.highestMode,
        epoch: marker.highestEpoch,
        rank: marker.highestRank
      });
    }
    const prev = highWaterByScope.get(scope);
    if (!prev || validated.epoch > prev.epoch || validated.rank > prev.rank) {
      highWaterByScope.set(scope, {
        mode: validated.mode,
        epoch: validated.epoch,
        rank: validated.rank
      });
    }
  }

  return {
    ...validated,
    marker
  };
}

function applyQueryOptions (query, { session = null, primaryMajority = false } = {}) {
  if (!query || typeof query !== 'object') return query;
  if (session && typeof query.session === 'function') {
    query.session(session);
  }
  if (!session && primaryMajority) {
    if (typeof query.read === 'function') query.read('primary');
    if (typeof query.readConcern === 'function') query.readConcern('majority');
  }
  return query;
}

async function findOneRecord (store, filter, { session = null, primaryMajority = false } = {}) {
  const query = store.findOne(filter);
  applyQueryOptions(query, { session, primaryMajority });
  if (query && typeof query.lean === 'function') {
    return query.lean();
  }
  return query;
}

async function queryWorkers (
  workerStore,
  filter,
  { session = null, primaryMajority = false } = {}
) {
  if (!workerStore || typeof workerStore.find !== 'function') {
    throw new CutoverCompatibilityError('Durable worker capability store with find() is required', {
      code: 'WORKER_STORE_UNAVAILABLE'
    });
  }
  const query = workerStore.find(filter);
  applyQueryOptions(query, { session, primaryMajority });
  if (query && typeof query.lean === 'function') {
    return query.lean();
  }
  return query;
}

/**
 * Verifies ALL non-stopped worker records for `scope` match the EXPLICIT complete expected
 * active worker inventory (`expectedWorkerIds`, required) and support the cutover guard.
 *
 * IMPORTANT:
 * - `expectedWorkerIds` is REQUIRED (never optional): checking only whichever workers happen
 *   to be registered in `DispatchWorkerCapability` cannot detect missing new workers or
 *   unregistered pre-guard processes.
 * - NEVER filters out stale/expired heartbeats as "safe" — a paused old process may still
 *   resume and send over WebSocket.
 * - Absence from `DispatchWorkerCapability` NEVER implies termination of an old worker.
 */
async function assertAllWorkersSupportGuard ({
  workerStore = null,
  scope = SCOPED_REPROVISION_SCOPE,
  minGuardVersion = CUTOVER_GUARD_VERSION,
  requireFencedFlags = true,
  expectedWorkerIds = null,
  expectedOldWorkerIds = null
} = {}) {
  assertValidScope(scope);
  const normalizedExpectedNew = normalizeWorkerIdList(
    expectedWorkerIds,
    'expectedWorkerIds',
    {
      ErrorClass: CutoverCompatibilityError,
      code: 'EXPECTED_WORKER_INVENTORY_REQUIRED',
      status: 503
    }
  );
  let normalizedExpectedOld = null;
  if (expectedOldWorkerIds !== null && expectedOldWorkerIds !== undefined) {
    normalizedExpectedOld = normalizeWorkerIdList(
      expectedOldWorkerIds,
      'expectedOldWorkerIds',
      {
        ErrorClass: CutoverCompatibilityError,
        code: 'EXPECTED_OLD_WORKERS_REQUIRED',
        status: 503
      }
    );
    assertDisjointWorkerInventories(normalizedExpectedNew, normalizedExpectedOld, {
      ErrorClass: CutoverCompatibilityError,
      status: 503
    });
  }

  const store = getWorkerStore(workerStore);
  let workers;
  try {
    workers = await queryWorkers(store, { scope, status: { $ne: 'stopped' } });
  } catch (err) {
    throw new CutoverCompatibilityError(
      `Failed to read worker capability registry: ${err && err.message ? err.message : err}`,
      { code: 'WORKER_REGISTRY_READ_ERROR' }
    );
  }

  if (!Array.isArray(workers) || workers.length === 0) {
    throw new CutoverCompatibilityError(
      `Refusing fenced_only for "${scope}": zero active guard-capable workers registered`,
      { code: 'NO_VERIFIED_GUARD_WORKERS', details: { scope, workerCount: 0 } }
    );
  }

  const incompatible = [];
  const activeOldWorkers = [];
  const seenIds = new Set();
  const expectedNewSet = new Set(normalizedExpectedNew);
  const expectedOldSet = normalizedExpectedOld ? new Set(normalizedExpectedOld) : null;

  for (const w of workers) {
    const id = w && typeof w.workerId === 'string' && w.workerId.trim()
      ? w.workerId.trim()
      : '<unknown-worker>';
    seenIds.add(id);

    if (expectedOldSet && expectedOldSet.has(id)) {
      activeOldWorkers.push({ workerId: id, status: w.status || 'unknown' });
    }

    const reasons = [];
    if (w.supportsCutoverGuard !== true) reasons.push('supportsCutoverGuard!=true');
    if (!Number.isInteger(w.guardVersion) || w.guardVersion < minGuardVersion) {
      reasons.push(`guardVersion(${w.guardVersion})<${minGuardVersion}`);
    }
    if (w.cutoverGuardEnabled !== true) reasons.push('cutoverGuardEnabled!=true');
    if (requireFencedFlags) {
      if (w.preDispatchFenceEnabled !== true) reasons.push('preDispatchFenceEnabled!=true');
      if (w.outboxRelayEnabled !== true) reasons.push('outboxRelayEnabled!=true');
    }
    if (reasons.length > 0) {
      incompatible.push({ workerId: id, status: w.status || 'unknown', reasons });
    }
  }

  if (activeOldWorkers.length > 0) {
    const list = activeOldWorkers.map((w) => `${w.workerId}(${w.status})`).join(', ');
    throw new CutoverCompatibilityError(
      `Refusing fenced_only for "${scope}": retired old workers are still non-stopped in ` +
      `capability registry (${list})`,
      {
        code: 'RETIRED_OLD_WORKER_STILL_ACTIVE',
        details: { scope, activeOldWorkers }
      }
    );
  }

  if (incompatible.length > 0) {
    const summary = incompatible
      .map((item) => `${item.workerId}[${item.reasons.join(',')}]`)
      .join('; ');
    throw new CutoverCompatibilityError(
      `Refusing fenced_only for "${scope}": incompatible non-stopped workers present (${summary})`,
      {
        code: 'INCOMPATIBLE_WORKERS_PRESENT',
        details: { scope, incompatible }
      }
    );
  }

  const missingExpected = normalizedExpectedNew.filter((id) => !seenIds.has(id));
  if (missingExpected.length > 0) {
    throw new CutoverCompatibilityError(
      `Refusing fenced_only for "${scope}": expected workers missing from capability registry ` +
      `(${missingExpected.join(', ')})`,
      {
        code: 'MISSING_EXPECTED_WORKERS',
        details: { scope, missingExpected }
      }
    );
  }

  const unexpectedActive = Array.from(seenIds).filter((id) => !expectedNewSet.has(id));
  if (unexpectedActive.length > 0) {
    throw new CutoverCompatibilityError(
      `Refusing fenced_only for "${scope}": unexpected non-stopped workers outside complete ` +
      `expectedWorkerIds inventory (${unexpectedActive.join(', ')})`,
      {
        code: 'UNEXPECTED_ACTIVE_WORKERS_PRESENT',
        details: { scope, unexpectedActive }
      }
    );
  }

  return {
    verifiedCount: workers.length,
    workerIds: Array.from(seenIds),
    expectedWorkerIds: normalizedExpectedNew
  };
}

const BASELINE_TXN_OPTIONS = Object.freeze({
  readConcern: { level: 'snapshot' },
  writeConcern: { w: 'majority' }
});
const MAX_BASELINE_TXN_ATTEMPTS = 5;
const MAX_BASELINE_COMMIT_RETRIES = 5;
const BASELINE_COMMIT_RETRY_DELAY_MS = 20;
const BASELINE_COMMIT_RETRY_BUDGET_MS = 5000;
const TXN_UNSUPPORTED_MESSAGE_PATTERN = new RegExp(
  '(transaction numbers are only allowed|transactions are not supported|' +
  'sessions are not supported|only allowed on a replica set|' +
  'does not support.*transaction|not supported in transaction|' +
  'replica set.*transaction)',
  'i'
);

function isDuplicateKeyError (err) {
  if (!err || typeof err !== 'object') return false;
  if (err.code === 11000) return true;
  if (Array.isArray(err.writeErrors) && err.writeErrors.some((w) => w && w.code === 11000)) {
    return true;
  }
  return false;
}

function isTransactionUnsupportedError (err) {
  if (!err || typeof err !== 'object') return false;
  if (err.code === 20 || err.code === 263 || err.code === 303) return true;
  if (err.name === 'MongoCompatibilityError') return true;
  const msg = typeof err.message === 'string' ? err.message : '';
  return TXN_UNSUPPORTED_MESSAGE_PATTERN.test(msg);
}

function isTransientTransactionError (err) {
  if (!err || typeof err !== 'object') return false;
  if (
    typeof err.hasErrorLabel === 'function' &&
    err.hasErrorLabel('TransientTransactionError')
  ) {
    return true;
  }
  if (Array.isArray(err.errorLabels) && err.errorLabels.includes('TransientTransactionError')) {
    return true;
  }
  if (err.code === 112 || err.codeName === 'WriteConflict') return true;
  return false;
}

function isUnknownTransactionCommitResult (err) {
  if (!err || typeof err !== 'object') return false;
  if (
    typeof err.hasErrorLabel === 'function' &&
    err.hasErrorLabel('UnknownTransactionCommitResult')
  ) {
    return true;
  }
  if (
    Array.isArray(err.errorLabels) &&
    err.errorLabels.includes('UnknownTransactionCommitResult')
  ) {
    return true;
  }
  return false;
}

function resolveSharedTransactionDb (stores, {
  operationLabel,
  storeNames,
  ErrorClass = CutoverTransitionError
}) {
  const dbs = stores.map((s) => (s && s.db ? s.db : null));
  if (dbs.some((d) => !d)) {
    throw new ErrorClass(
      `${operationLabel} requires ${storeNames} to share a MongoDB connection supporting ` +
      'startSession() for a replica-set transaction; failing closed without falling back to ' +
      'non-transactional writes',
      { code: 'CUTOVER_TRANSACTION_UNAVAILABLE', status: 503 }
    );
  }
  const sharedDb = dbs[0];
  if (dbs.some((d) => d !== sharedDb)) {
    throw new ErrorClass(
      `${operationLabel} requires ${storeNames} to share the same MongoDB connection/session; ` +
      'failing closed without falling back to non-transactional writes',
      { code: 'CUTOVER_TRANSACTION_CONNECTION_MISMATCH', status: 503 }
    );
  }
  if (typeof sharedDb.startSession !== 'function') {
    throw new ErrorClass(
      `MongoDB connection does not expose startSession() for ${operationLabel}; ` +
      'failing closed without falling back to non-transactional writes',
      { code: 'CUTOVER_TRANSACTION_UNAVAILABLE', status: 503 }
    );
  }
  return sharedDb;
}

function resolveBaselineTransactionDb (store, mStore) {
  return resolveSharedTransactionDb([store, mStore], {
    operationLabel: 'Atomic baseline initialization',
    storeNames: 'both DispatchCutoverState and DispatchCutoverMarker',
    ErrorClass: CutoverTransitionError
  });
}

function assertValidTransactionSession (session, { ErrorClass = CutoverTransitionError } = {}) {
  if (
    !session ||
    typeof session.startTransaction !== 'function' ||
    typeof session.commitTransaction !== 'function' ||
    typeof session.abortTransaction !== 'function' ||
    typeof session.endSession !== 'function'
  ) {
    throw new ErrorClass(
      'MongoDB session does not support startTransaction/commitTransaction/abortTransaction/' +
      'endSession; failing closed without falling back to non-transactional writes',
      { code: 'CUTOVER_TRANSACTION_UNAVAILABLE', status: 503 }
    );
  }
}

async function commitSessionWithRetry (session, {
  maxRetries = MAX_BASELINE_COMMIT_RETRIES,
  retryDelayMs = BASELINE_COMMIT_RETRY_DELAY_MS,
  retryBudgetMs = BASELINE_COMMIT_RETRY_BUDGET_MS
} = {}) {
  const deadline = Date.now() + retryBudgetMs;
  let lastError = null;
  let sawUnknownCommitResult = false;
  let attempts = 0;

  for (let attempt = 1; attempt <= maxRetries; attempt += 1) {
    attempts = attempt;
    try {
      await session.commitTransaction();
      return {
        committed: true,
        error: null,
        sawUnknownCommitResult,
        attempts
      };
    } catch (err) {
      lastError = err;
      if (isUnknownTransactionCommitResult(err)) {
        sawUnknownCommitResult = true;
        const remainingMs = deadline - Date.now();
        if (attempt < maxRetries && remainingMs > 0) {
          const backoffMs = Math.min(retryDelayMs * attempt, remainingMs);
          await new Promise((resolve) => setTimeout(resolve, backoffMs));
          continue;
        }
      }
      break;
    }
  }

  return {
    committed: false,
    error: lastError,
    sawUnknownCommitResult,
    attempts
  };
}

async function readBackPrimaryMajorityEpoch0Baseline ({ store, mStore, scope }) {
  let stateDoc = null;
  let markerDoc = null;
  try {
    [stateDoc, markerDoc] = await Promise.all([
      findOneRecord(store, { scope }, { primaryMajority: true }),
      findOneRecord(mStore, { scope }, { primaryMajority: true })
    ]);
    // Avoid false partial-pair classification from a torn non-transactional read across a
    // concurrent atomic commit: re-read both once if only one side was observed.
    if (Boolean(stateDoc) !== Boolean(markerDoc)) {
      [stateDoc, markerDoc] = await Promise.all([
        findOneRecord(store, { scope }, { primaryMajority: true }),
        findOneRecord(mStore, { scope }, { primaryMajority: true })
      ]);
    }
  } catch (err) {
    return {
      proven: false,
      reason: `primary majority read-back failed: ${err && err.message ? err.message : err}`,
      stateDoc: null,
      markerDoc: null
    };
  }

  if (!stateDoc || !markerDoc) {
    const statePresent = Boolean(stateDoc);
    const markerPresent = Boolean(markerDoc);
    return {
      proven: false,
      reason: `primary majority read-back observed statePresent=${statePresent}, ` +
        `markerPresent=${markerPresent}`,
      stateDoc,
      markerDoc
    };
  }

  try {
    const validatedState = validateCutoverRecord(stateDoc, scope, { updateHighWater: false });
    const validatedMarker = validateMarkerRecord(markerDoc, scope, { updateHighWater: false });
    if (
      validatedState.mode === CUTOVER_MODES.LEGACY &&
      validatedState.epoch === 0 &&
      validatedState.rank === 0 &&
      validatedMarker.highestMode === CUTOVER_MODES.LEGACY &&
      validatedMarker.highestEpoch === 0 &&
      validatedMarker.highestRank === 0 &&
      validatedMarker.baselineInitialized === true
    ) {
      return {
        proven: true,
        stateDoc,
        markerDoc,
        validatedState,
        validatedMarker
      };
    }
    return {
      proven: false,
      reason: 'primary majority read-back observed non-epoch-0 pair ' +
        `(state=${validatedState.mode}:${validatedState.epoch}, ` +
        `marker=${validatedMarker.highestMode}:${validatedMarker.highestEpoch})`,
      stateDoc,
      markerDoc
    };
  } catch (err) {
    return {
      proven: false,
      reason: 'primary majority read-back validation failed: ' +
        `${err && err.message ? err.message : err}`,
      stateDoc,
      markerDoc
    };
  }
}

async function safeAbortTransaction (session) {
  if (!session || typeof session.abortTransaction !== 'function') return;
  try {
    if (typeof session.inTransaction === 'function' && !session.inTransaction()) {
      return;
    }
    await session.abortTransaction();
  } catch {
    // Ignore abort errors when server already aborted or standalone rejected transaction start
  }
}

async function safeEndSession (session) {
  if (!session || typeof session.endSession !== 'function') return;
  try {
    await session.endSession();
  } catch {
    // Ignore session cleanup errors after primary failure
  }
}

function evaluateExistingBaselinePair ({
  existingState,
  existingMarker,
  scope,
  updateHighWater = true
}) {
  if (existingMarker && (existingMarker.highestEpoch > 0 || existingMarker.highestRank > 0)) {
    throw new CutoverTransitionError(
      `Refusing to initialize legacy baseline for "${scope}": durable monotonic marker has ` +
      `already advanced to ${existingMarker.highestMode} (epoch=${existingMarker.highestEpoch}); ` +
      'separate manually authorized recovery is required',
      { code: 'CUTOVER_MONOTONICITY_MARKER_VIOLATION', status: 409 }
    );
  }

  if (existingState) {
    const validated = validateCutoverRecord(existingState, scope, { updateHighWater });
    if (
      validated.mode !== CUTOVER_MODES.LEGACY ||
      validated.epoch !== 0 ||
      validated.rank !== 0
    ) {
      if (!existingMarker) {
        throw new CutoverTransitionError(
          `Refusing baseline initialization for "${scope}": DispatchCutoverState is already ` +
          `advanced (${validated.mode}, epoch=${validated.epoch}) while durable monotonic ` +
          'marker is missing (possible marker deletion or partial restore); failing closed ' +
          'without recreating marker — separate manually authorized recovery is required',
          { code: 'CUTOVER_MARKER_MISSING_AFTER_ADVANCE', status: 409 }
        );
      }
      throw new CutoverTransitionError(
        `Refusing baseline initialization for "${scope}": DispatchCutoverState has already ` +
        `advanced to ${validated.mode} (epoch=${validated.epoch}); baseline initialization only ` +
        'creates or verifies paired legacy (epoch=0) baseline — separate manually authorized ' +
        'recovery is required',
        { code: 'CUTOVER_STATE_ALREADY_ADVANCED', status: 409 }
      );
    }

    if (!existingMarker) {
      throw new CutoverTransitionError(
        `Refusing baseline initialization for "${scope}": DispatchCutoverState exists ` +
        '(legacy, epoch=0) while durable monotonic marker is missing (partial initial write, ' +
        'marker deletion, or partial restore); failing closed without self-heal — separate ' +
        'manually authorized recovery is required',
        { code: 'CUTOVER_MARKER_MISSING', status: 409 }
      );
    }

    if (
      existingMarker.highestMode !== CUTOVER_MODES.LEGACY ||
      existingMarker.highestEpoch !== 0 ||
      existingMarker.highestRank !== 0 ||
      existingMarker.baselineInitialized !== true
    ) {
      throw new CutoverTransitionError(
        `Refusing baseline initialization for "${scope}": durable monotonic marker ` +
        `(${existingMarker.highestMode}, epoch=${existingMarker.highestEpoch}) does not match ` +
        'intact legacy (epoch=0) baseline — separate manually authorized recovery is required',
        { code: 'CUTOVER_MONOTONICITY_MARKER_VIOLATION', status: 409 }
      );
    }

    // Intact paired epoch-0 legacy baseline (state + marker both present at epoch 0): idempotent
    return validated;
  }

  if (existingMarker) {
    throw new CutoverTransitionError(
      `Refusing baseline initialization for "${scope}": durable monotonic marker already ` +
      'exists while DispatchCutoverState is missing (possible deletion or partial restore); ' +
      'failing closed without recreating state — separate manually authorized recovery is required',
      { code: 'CUTOVER_STATE_MISSING_AFTER_INIT', status: 409 }
    );
  }

  return null;
}

async function verifyPreBaselineConditions ({ store, mStore, wStore, scope }) {
  let [existingState, existingMarker] = await Promise.all([
    findOneRecord(store, { scope }, { primaryMajority: true }),
    readCutoverMarker({
      markerStore: mStore,
      scope,
      updateHighWater: true,
      primaryMajority: true
    })
  ]);
  // Guard against a torn read straddling a concurrent atomic baseline commit before classifying
  // a state-only or marker-only partial pair.
  if (Boolean(existingState) !== Boolean(existingMarker)) {
    [existingState, existingMarker] = await Promise.all([
      findOneRecord(store, { scope }, { primaryMajority: true }),
      readCutoverMarker({
        markerStore: mStore,
        scope,
        updateHighWater: true,
        primaryMajority: true
      })
    ]);
  }
  const evaluated = evaluateExistingBaselinePair({
    existingState,
    existingMarker,
    scope,
    updateHighWater: true
  });
  if (evaluated) return evaluated;

  const prevStateHighWater = highWaterByScope.get(scope);
  if (prevStateHighWater && (prevStateHighWater.epoch > 0 || prevStateHighWater.rank > 0)) {
    throw new CutoverTransitionError(
      `Refusing baseline initialization for "${scope}": process previously observed advanced ` +
      `cutover state ${prevStateHighWater.mode} (epoch=${prevStateHighWater.epoch}); ` +
      'separate manually authorized recovery is required',
      { code: 'CUTOVER_MONOTONICITY_VIOLATION', status: 409 }
    );
  }
  const prevMarkerHighWater = markerHighWaterByScope.get(scope);
  if (prevMarkerHighWater && (prevMarkerHighWater.epoch > 0 || prevMarkerHighWater.rank > 0)) {
    throw new CutoverTransitionError(
      `Refusing baseline initialization for "${scope}": process previously observed advanced ` +
      `durable marker ${prevMarkerHighWater.mode} (epoch=${prevMarkerHighWater.epoch}); ` +
      'separate manually authorized recovery is required',
      { code: 'CUTOVER_MONOTONICITY_VIOLATION', status: 409 }
    );
  }

  const existingWorkers = await queryWorkers(wStore, { scope }, { primaryMajority: true });
  if (Array.isArray(existingWorkers) && existingWorkers.length > 0) {
    throw new CutoverTransitionError(
      `Refusing baseline initialization for "${scope}": ${existingWorkers.length} ` +
      'DispatchWorkerCapability record(s) already exist while DispatchCutoverState is missing; ' +
      'separate manually authorized recovery is required',
      { code: 'CUTOVER_STATE_MISSING_WITH_WORKER_RECORDS', status: 409 }
    );
  }

  return null;
}

/**
 * Explicit one-time baseline initialization for pre-cutover legacy clusters.
 *
 * STRICT PREREQUISITES & FAIL-CLOSED INVARIANTS:
 * - Requires a MongoDB replica set supporting multi-document transactions with majority write
 *   concern (`writeConcern: { w: 'majority' }`). Both baseline inserts (`DispatchCutoverState`
 *   at `mode: 'legacy', epoch: 0` AND `DispatchCutoverMarker` at
 *   `highestMode: 'legacy', highestEpoch: 0, highestRank: 0, baselineInitialized: true`) execute
 *   inside ONE replica-set transaction/session with `{ session }` passed explicitly to both
 *   model operations, aborting on either failure so neither record is stranded.
 * - Fails closed if transactions/sessions are unsupported or unavailable — NEVER falls back to
 *   two non-transactional writes.
 * - ONLY creates the paired epoch-0 legacy baseline when BOTH records are absent, in-process
 *   high-water marks have not advanced, and no `DispatchWorkerCapability` records exist for the
 *   scope.
 * - Idempotent ONLY when BOTH records already exist and form an intact epoch-0 legacy pair
 *   (including converging cleanly after concurrent initializer unique-index/write conflicts).
 * - If EITHER record is missing while the other exists (pre-existing partial pair, marker/state
 *   deletion, or partial restore), or if either record has already advanced beyond legacy
 *   (epoch 0), this function FAILS CLOSED without recreating, repairing, or self-healing any
 *   database record. Separate manually authorized operational recovery is required.
 */
async function initializeCutoverState ({
  cutoverStore = null,
  markerStore = null,
  workerStore = null,
  scope = SCOPED_REPROVISION_SCOPE,
  minGuardVersion = CUTOVER_GUARD_VERSION,
  updatedBy = '',
  reason = 'Initialize legacy cutover baseline',
  now = new Date()
} = {}) {
  assertValidScope(scope);
  const actor = assertSafeOperatorString(updatedBy, 'updatedBy');
  const safeReason = assertSafeOperatorString(reason, 'reason', 256);
  if (!Number.isInteger(minGuardVersion) || minGuardVersion < 1) {
    throw new CutoverTransitionError('minGuardVersion must be a positive integer', {
      code: 'INVALID_GUARD_VERSION',
      status: 400
    });
  }

  const store = getCutoverStore(cutoverStore);
  if (!store || typeof store.findOne !== 'function' || typeof store.create !== 'function') {
    throw new CutoverTransitionError(
      'Durable cutover store with findOne() and create() is required',
      { code: 'CUTOVER_STORE_UNAVAILABLE', status: 503 }
    );
  }
  const mStore = getMarkerStore(markerStore);
  if (!mStore || typeof mStore.findOne !== 'function' || typeof mStore.create !== 'function') {
    throw new CutoverTransitionError(
      'Durable cutover marker store with findOne() and create() is required',
      { code: 'CUTOVER_MARKER_STORE_UNAVAILABLE', status: 503 }
    );
  }
  const wStore = getWorkerStore(workerStore);

  const preExisting = await verifyPreBaselineConditions({ store, mStore, wStore, scope });
  if (preExisting) return preExisting;

  const txDb = resolveBaselineTransactionDb(store, mStore);

  const stateDoc = {
    scope,
    mode: CUTOVER_MODES.LEGACY,
    epoch: 0,
    minGuardVersion,
    drainingStartedAt: null,
    fencedOnlyActivatedAt: null,
    quiescenceGate: {
      attested: false,
      attestedBy: '',
      attestedAt: null,
      drainingEpoch: null,
      oldWorkersTerminatedConfirmed: false,
      kueDrainVerifiedConfirmed: false,
      attestationTicket: '',
      notes: '',
      expectedNewWorkerIds: [],
      expectedOldWorkerIds: [],
      oldWorkerEvidence: [],
      operatorEvidenceUnverifiableByDb: true
    },
    updatedBy: actor,
    lastTransitionReason: safeReason,
    registrationSeq: 0,
    createdAt: now,
    updatedAt: now
  };

  const markerDoc = {
    scope,
    highestMode: CUTOVER_MODES.LEGACY,
    highestEpoch: 0,
    highestRank: CUTOVER_MODE_RANK.legacy,
    baselineInitialized: true,
    baselineInitializedAt: now,
    lastAdvancedAt: null,
    updatedBy: actor,
    lastTransitionReason: safeReason,
    updatedAt: now
  };

  for (let attempt = 1; attempt <= MAX_BASELINE_TXN_ATTEMPTS; attempt += 1) {
    if (attempt > 1) {
      const retryVerified = await verifyPreBaselineConditions({ store, mStore, wStore, scope });
      if (retryVerified) return retryVerified;
    }

    let session = null;
    let txnError = null;
    let commitAttempted = false;
    let commitOutcome = null;
    try {
      try {
        session = await txDb.startSession();
      } catch (err) {
        const errMsg = err && err.message ? err.message : err;
        if (isTransactionUnsupportedError(err)) {
          throw new CutoverTransitionError(
            `Replica-set transactions are unsupported for "${scope}": ${errMsg}. ` +
            'Failing closed without falling back to non-transactional writes',
            { code: 'CUTOVER_TRANSACTION_UNSUPPORTED', status: 503 }
          );
        }
        throw new CutoverTransitionError(
          `Failed to start MongoDB session for atomic baseline initialization of "${scope}": ` +
          `${errMsg}. Failing closed without falling back to non-transactional writes`,
          { code: 'CUTOVER_TRANSACTION_UNAVAILABLE', status: 503 }
        );
      }

      assertValidTransactionSession(session);

      try {
        session.startTransaction(BASELINE_TXN_OPTIONS);
      } catch (err) {
        const errMsg = err && err.message ? err.message : err;
        if (isTransactionUnsupportedError(err)) {
          throw new CutoverTransitionError(
            `Replica-set transactions are unsupported for "${scope}": ${errMsg}. ` +
            'Failing closed without falling back to non-transactional writes',
            { code: 'CUTOVER_TRANSACTION_UNSUPPORTED', status: 503 }
          );
        }
        throw new CutoverTransitionError(
          `Failed to start replica-set transaction for "${scope}": ${errMsg}. ` +
          'Failing closed without falling back to non-transactional writes',
          { code: 'CUTOVER_TRANSACTION_UNAVAILABLE', status: 503 }
        );
      }

      // Defense-in-depth check for pre-existing worker rows committed before this snapshot
      // (including stopped workers). We NEVER rely on this snapshot read as a phantom lock:
      // serialization with concurrent registerWorkerCapability() is enforced by requiring
      // registration to transact against a committed intact state+marker baseline and write
      // the per-scope DispatchCutoverState coordination document.
      const txnExistingWorkers = await queryWorkers(wStore, { scope }, { session });
      if (Array.isArray(txnExistingWorkers) && txnExistingWorkers.length > 0) {
        throw new CutoverTransitionError(
          `Refusing baseline initialization for "${scope}": ${txnExistingWorkers.length} ` +
          'DispatchWorkerCapability record(s) already exist while DispatchCutoverState is ' +
          'missing; separate manually authorized recovery is required',
          { code: 'CUTOVER_STATE_MISSING_WITH_WORKER_RECORDS', status: 409 }
        );
      }

      const createdStateRes = await store.create([stateDoc], { session });
      const createdState = Array.isArray(createdStateRes) ? createdStateRes[0] : createdStateRes;
      const validatedState = validateCutoverRecord(createdState, scope, {
        updateHighWater: false
      });

      const createdMarkerRes = await mStore.create([markerDoc], { session });
      const createdMarker = Array.isArray(createdMarkerRes)
        ? createdMarkerRes[0]
        : createdMarkerRes;
      const validatedMarker = validateMarkerRecord(createdMarker, scope, {
        updateHighWater: false
      });

      if (
        validatedMarker.highestMode !== CUTOVER_MODES.LEGACY ||
        validatedMarker.highestEpoch !== 0 ||
        validatedMarker.highestRank !== 0 ||
        validatedMarker.baselineInitialized !== true
      ) {
        throw new CutoverTransitionError(
          `Refusing baseline commit for "${scope}": created durable marker ` +
          `(${validatedMarker.highestMode}, epoch=${validatedMarker.highestEpoch}) is not an ` +
          'intact legacy (epoch=0) baseline',
          { code: 'CUTOVER_MONOTONICITY_MARKER_VIOLATION', status: 409 }
        );
      }

      commitAttempted = true;
      commitOutcome = await commitSessionWithRetry(session);

      if (commitOutcome.committed) {
        // Update in-process high-water marks ONLY after majority commit succeeds
        validateCutoverRecord(createdState, scope, { updateHighWater: true });
        validateMarkerRecord(createdMarker, scope, { updateHighWater: true });
        return validatedState;
      }
    } catch (err) {
      // ONLY abort on definite pre-commit failure. Once commitTransaction() has been attempted,
      // the transaction may have committed on the server; never abort or falsely claim rollback.
      if (!commitAttempted) {
        await safeAbortTransaction(session);
      }
      txnError = err;
    } finally {
      await safeEndSession(session);
    }

    if (commitAttempted && commitOutcome && !commitOutcome.committed) {
      const commitErr = commitOutcome.error;

      if (!commitOutcome.sawUnknownCommitResult && isTransactionUnsupportedError(commitErr)) {
        const errMsg = commitErr && commitErr.message ? commitErr.message : commitErr;
        throw new CutoverTransitionError(
          `Replica-set transactions are required for atomic baseline initialization of "${scope}"` +
          ` (${errMsg}); failing closed without falling back to non-transactional writes`,
          { code: 'CUTOVER_TRANSACTION_UNSUPPORTED', status: 503 }
        );
      }

      if (
        !commitOutcome.sawUnknownCommitResult &&
        commitOutcome.attempts === 1 &&
        isDuplicateKeyError(commitErr)
      ) {
        const [concurrentState, concurrentMarker] = await Promise.all([
          findOneRecord(store, { scope }, { primaryMajority: true }),
          readCutoverMarker({
            markerStore: mStore,
            scope,
            updateHighWater: true,
            primaryMajority: true
          })
        ]);
        const evaluated = evaluateExistingBaselinePair({
          existingState: concurrentState,
          existingMarker: concurrentMarker,
          scope,
          updateHighWater: true
        });
        if (evaluated) return evaluated;
        throw new CutoverTransitionError(
          `Atomic baseline initialization for "${scope}" encountered a unique index conflict at ` +
          'commit and did not observe an intact baseline pair; failing closed',
          { code: 'CUTOVER_BASELINE_TXN_ABORTED', status: 503 }
        );
      }

      if (
        !commitOutcome.sawUnknownCommitResult &&
        commitOutcome.attempts === 1 &&
        isTransientTransactionError(commitErr)
      ) {
        if (attempt < MAX_BASELINE_TXN_ATTEMPTS) {
          await new Promise((resolve) => setTimeout(resolve, 10 * attempt));
          continue;
        }
        const converged = await verifyPreBaselineConditions({ store, mStore, wStore, scope });
        if (converged) return converged;
        const errMsg = commitErr && commitErr.message ? commitErr.message : commitErr;
        throw new CutoverTransitionError(
          'Atomic baseline initialization transaction hit repeated transient conflicts for ' +
          `"${scope}": ${errMsg}. Neither DispatchCutoverState nor DispatchCutoverMarker was ` +
          'committed',
          { code: 'CUTOVER_BASELINE_TXN_CONFLICT', status: 503 }
        );
      }

      // UnknownTransactionCommitResult (after bounded same-session commit retries) or other
      // unacknowledged commit failure: perform primary majority read-back of state+marker.
      // Classify intact epoch-0 pair as proven baseline; otherwise fail closed with distinct
      // CUTOVER_BASELINE_COMMIT_UNKNOWN (NEVER falsely claiming rollback).
      const readBack = await readBackPrimaryMajorityEpoch0Baseline({ store, mStore, scope });
      if (readBack.proven) {
        validateCutoverRecord(readBack.stateDoc, scope, { updateHighWater: true });
        validateMarkerRecord(readBack.markerDoc, scope, { updateHighWater: true });
        return readBack.validatedState;
      }

      const errMsg = commitErr && commitErr.message ? commitErr.message : commitErr;
      throw new CutoverTransitionError(
        `Atomic baseline initialization commit outcome is unknown for "${scope}" after ` +
        `${commitOutcome.attempts} commit attempt(s) on the same session (${errMsg}); ` +
        `${readBack.reason}. Cannot claim rollback — verify durable primary state manually`,
        { code: 'CUTOVER_BASELINE_COMMIT_UNKNOWN', status: 503 }
      );
    }

    if (txnError instanceof CutoverTransitionError || txnError instanceof CutoverAdmissionError) {
      throw txnError;
    }

    if (isTransactionUnsupportedError(txnError)) {
      const errMsg = txnError && txnError.message ? txnError.message : txnError;
      throw new CutoverTransitionError(
        `Replica-set transactions are required for atomic baseline initialization of "${scope}" ` +
        `(${errMsg}); failing closed without falling back to non-transactional writes`,
        { code: 'CUTOVER_TRANSACTION_UNSUPPORTED', status: 503 }
      );
    }

    if (isTransientTransactionError(txnError)) {
      if (attempt < MAX_BASELINE_TXN_ATTEMPTS) {
        await new Promise((resolve) => setTimeout(resolve, 10 * attempt));
        continue;
      }
      const converged = await verifyPreBaselineConditions({ store, mStore, wStore, scope });
      if (converged) return converged;
      const errMsg = txnError && txnError.message ? txnError.message : txnError;
      throw new CutoverTransitionError(
        'Atomic baseline initialization transaction hit repeated transient conflicts for ' +
        `"${scope}": ${errMsg}. Neither DispatchCutoverState nor DispatchCutoverMarker was ` +
        'committed',
        { code: 'CUTOVER_BASELINE_TXN_CONFLICT', status: 503 }
      );
    }

    if (isDuplicateKeyError(txnError)) {
      const [concurrentState, concurrentMarker] = await Promise.all([
        findOneRecord(store, { scope }, { primaryMajority: true }),
        readCutoverMarker({
          markerStore: mStore,
          scope,
          updateHighWater: true,
          primaryMajority: true
        })
      ]);
      const evaluated = evaluateExistingBaselinePair({
        existingState: concurrentState,
        existingMarker: concurrentMarker,
        scope,
        updateHighWater: true
      });
      if (evaluated) return evaluated;
      throw new CutoverTransitionError(
        `Atomic baseline initialization for "${scope}" encountered a unique index conflict and ` +
        'aborted, but neither baseline record is currently present; failing closed',
        { code: 'CUTOVER_BASELINE_TXN_ABORTED', status: 503 }
      );
    }

    const errMsg = txnError && txnError.message ? txnError.message : txnError;
    throw new CutoverTransitionError(
      `Atomic baseline initialization transaction aborted before commit for "${scope}": ` +
      `${errMsg}. Neither DispatchCutoverState nor DispatchCutoverMarker was committed; ` +
      'failing closed without fallback to non-transactional writes',
      { code: 'CUTOVER_BASELINE_TXN_ABORTED', status: 503 }
    );
  }
}

async function transitionToDraining ({
  cutoverStore = null,
  markerStore = null,
  scope = SCOPED_REPROVISION_SCOPE,
  expectedEpoch = 0,
  updatedBy = '',
  reason = '',
  now = new Date()
} = {}) {
  assertValidScope(scope);
  if (expectedEpoch !== 0) {
    throw new CutoverTransitionError(
      `Monotonic transition legacy -> draining requires expectedEpoch=0 (got ${expectedEpoch})`,
      { code: 'NON_MONOTONIC_TRANSITION', status: 409 }
    );
  }
  const actor = assertSafeOperatorString(updatedBy, 'updatedBy');
  const safeReason = assertSafeOperatorString(reason, 'reason', 256);

  const store = getCutoverStore(cutoverStore);
  const mStore = getMarkerStore(markerStore);
  if (!store || typeof store.findOneAndUpdate !== 'function') {
    throw new CutoverTransitionError('Durable cutover store with findOneAndUpdate() is required', {
      code: 'CUTOVER_STORE_UNAVAILABLE',
      status: 503
    });
  }

  const existingMarker = await readCutoverMarker({
    markerStore: mStore,
    scope,
    updateHighWater: true
  });
  if (
    existingMarker &&
    (existingMarker.highestEpoch > expectedEpoch ||
      existingMarker.highestRank > CUTOVER_MODE_RANK.legacy)
  ) {
    throw new CutoverTransitionError(
      `Monotonic transition to draining rejected for "${scope}": durable monotonic marker is ` +
      `already ${existingMarker.highestMode} (epoch=${existingMarker.highestEpoch})`,
      { code: 'CUTOVER_MONOTONICITY_MARKER_VIOLATION', status: 409 }
    );
  }

  const nextEpoch = expectedEpoch + 1;
  const updated = await store.findOneAndUpdate(
    { scope, mode: CUTOVER_MODES.LEGACY, epoch: expectedEpoch },
    {
      $set: {
        mode: CUTOVER_MODES.DRAINING,
        epoch: nextEpoch,
        drainingStartedAt: now,
        updatedBy: actor,
        lastTransitionReason: safeReason,
        updatedAt: now
      }
    },
    { new: true }
  );

  if (!updated) {
    const current = await store.findOne({ scope });
    if (!current) {
      throw new CutoverTransitionError(
        `Cannot transition "${scope}" to draining: cutover state is not initialized`,
        { code: 'CUTOVER_STATE_NOT_INITIALIZED', status: 409 }
      );
    }
    throw new CutoverTransitionError(
      `Monotonic transition to draining rejected for "${scope}": current state is ` +
      `${current.mode} (epoch=${current.epoch}); legacy (epoch=0) required`,
      { code: 'NON_MONOTONIC_TRANSITION', status: 409 }
    );
  }

  const validated = validateCutoverRecord(updated, scope);
  await advanceDurableMarker({
    markerStore: mStore,
    scope,
    mode: CUTOVER_MODES.DRAINING,
    epoch: nextEpoch,
    updatedBy: actor,
    reason: safeReason,
    now
  });
  return validated;
}

/**
 * Explicit, operator-attested monotonic transition `draining -> fenced_only`.
 * NEVER called automatically.
 *
 * Requires:
 * 1. Complete explicit inventory of expected new (active guard-capable) AND expected old
 *    (retired/quiesced) workers; old and new inventories must be non-empty and disjoint.
 * 2. Independent operator evidence (`attestation.oldWorkerEvidence`) for EVERY expected old
 *    worker proving retirement/quiescence out-of-band. Absence from `DispatchWorkerCapability`,
 *    an empty Kue list, or expired heartbeats/permits MUST NEVER imply termination.
 * 3. Exact match of all non-stopped capability registry workers to `expectedWorkerIds` with
 *    guard support and fenced flags enabled.
 *
 * HONEST OPERATIONAL LIMITATION:
 * MongoDB only stores and structurally validates the operator-supplied inventory and evidence
 * metadata. MongoDB CANNOT mechanically prove that operator evidence is truthful or that no
 * unregistered/SIGSTOP-paused pre-guard OS process still exists on any host; the hard
 * operational gate remains.
 */
async function transitionToFencedOnly ({
  cutoverStore = null,
  markerStore = null,
  workerStore = null,
  scope = SCOPED_REPROVISION_SCOPE,
  expectedEpoch,
  attestation = null,
  updatedBy = '',
  reason = '',
  expectedWorkerIds = null,
  expectedNewWorkerIds = null,
  expectedOldWorkerIds = null,
  workerInventory = null,
  now = new Date()
} = {}) {
  assertValidScope(scope);
  if (!Number.isInteger(expectedEpoch) || expectedEpoch < 1) {
    throw new CutoverTransitionError(
      `Transition to fenced_only requires draining expectedEpoch>=1 (got ${expectedEpoch})`,
      { code: 'DRAINING_REQUIRED_BEFORE_FENCED_ONLY', status: 409 }
    );
  }
  const actor = assertSafeOperatorString(updatedBy, 'updatedBy');
  const safeReason = assertSafeOperatorString(reason, 'reason', 256);

  if (!attestation || typeof attestation !== 'object') {
    throw new CutoverTransitionError(
      'Explicit quiescence/drain attestation is required before transitioning to fenced_only',
      { code: 'QUIESCENCE_ATTESTATION_REQUIRED', status: 400 }
    );
  }
  if (
    attestation.inferredFromEmptyKue === true ||
    attestation.inferredFromExpiredPermit === true ||
    attestation.inferredFromRegistryAbsence === true ||
    attestation.inferredFromTtlExpiry === true ||
    attestation.inferredFromStaleHeartbeat === true
  ) {
    throw new CutoverTransitionError(
      'Refusing fenced_only: safety must never be inferred from an empty Kue list, ' +
      'an expired permit, TTL expiry, stale heartbeat, or absence from the worker registry',
      { code: 'UNSAFE_QUIESCENCE_INFERENCE_REJECTED', status: 400 }
    );
  }
  if (attestation.oldWorkersTerminatedConfirmed !== true) {
    throw new CutoverTransitionError(
      'Refusing fenced_only: explicit oldWorkersTerminatedConfirmed=true quiescence attestation ' +
      'is required (paused pre-guard processes may still send)',
      { code: 'OLD_WORKER_QUIESCENCE_UNPROVEN', status: 409 }
    );
  }
  if (attestation.kueDrainVerifiedConfirmed !== true) {
    throw new CutoverTransitionError(
      'Refusing fenced_only: explicit kueDrainVerifiedConfirmed=true drain attestation is required',
      { code: 'KUE_DRAIN_NOT_ATTESTED', status: 409 }
    );
  }
  if (attestation.drainingEpoch !== expectedEpoch) {
    throw new CutoverTransitionError(
      `Attestation drainingEpoch (${attestation.drainingEpoch}) must match ` +
      `expectedEpoch (${expectedEpoch})`,
      { code: 'ATTESTATION_EPOCH_MISMATCH', status: 409 }
    );
  }

  const rawExpectedNew = expectedWorkerIds ??
    expectedNewWorkerIds ??
    (workerInventory && workerInventory.expectedNewWorkerIds) ??
    null;
  const rawExpectedOld = expectedOldWorkerIds ??
    (workerInventory && workerInventory.expectedOldWorkerIds) ??
    attestation.expectedOldWorkerIds ??
    null;

  const normalizedExpectedNew = normalizeWorkerIdList(
    rawExpectedNew,
    'expectedWorkerIds',
    { code: 'EXPECTED_NEW_WORKERS_REQUIRED', status: 400 }
  );
  const normalizedExpectedOld = normalizeWorkerIdList(
    rawExpectedOld,
    'expectedOldWorkerIds',
    { code: 'EXPECTED_OLD_WORKERS_REQUIRED', status: 400 }
  );
  assertDisjointWorkerInventories(normalizedExpectedNew, normalizedExpectedOld);

  const normalizedOldEvidence = validateOldWorkerEvidence(
    attestation.oldWorkerEvidence,
    normalizedExpectedOld
  );

  const attestedBy = assertSafeOperatorString(attestation.attestedBy, 'attestation.attestedBy');
  const attestationTicket = assertSafeOperatorString(
    attestation.attestationTicket,
    'attestation.attestationTicket'
  );
  const notes = typeof attestation.notes === 'string' && attestation.notes.trim()
    ? assertSafeOperatorString(attestation.notes, 'attestation.notes', 256)
    : '';

  const store = getCutoverStore(cutoverStore);
  const mStore = getMarkerStore(markerStore);
  const current = await readCutoverState({
    cutoverStore: store,
    markerStore: mStore,
    workerStore,
    scope
  });
  if (current.mode !== CUTOVER_MODES.DRAINING || current.epoch !== expectedEpoch) {
    throw new CutoverTransitionError(
      `Transition to fenced_only requires durable state draining (epoch=${expectedEpoch}), ` +
      `found ${current.mode} (epoch=${current.epoch})`,
      { code: 'DRAINING_REQUIRED_BEFORE_FENCED_ONLY', status: 409 }
    );
  }

  await assertAllWorkersSupportGuard({
    workerStore,
    scope,
    minGuardVersion: current.minGuardVersion,
    requireFencedFlags: true,
    expectedWorkerIds: normalizedExpectedNew,
    expectedOldWorkerIds: normalizedExpectedOld
  });

  const nextEpoch = expectedEpoch + 1;
  const updated = await store.findOneAndUpdate(
    { scope, mode: CUTOVER_MODES.DRAINING, epoch: expectedEpoch },
    {
      $set: {
        mode: CUTOVER_MODES.FENCED_ONLY,
        epoch: nextEpoch,
        fencedOnlyActivatedAt: now,
        quiescenceGate: {
          attested: true,
          attestedBy,
          attestedAt: now,
          drainingEpoch: expectedEpoch,
          oldWorkersTerminatedConfirmed: true,
          kueDrainVerifiedConfirmed: true,
          attestationTicket,
          notes,
          expectedNewWorkerIds: normalizedExpectedNew,
          expectedOldWorkerIds: normalizedExpectedOld,
          oldWorkerEvidence: normalizedOldEvidence,
          operatorEvidenceUnverifiableByDb: true
        },
        updatedBy: actor,
        lastTransitionReason: safeReason,
        updatedAt: now
      }
    },
    { new: true }
  );

  if (!updated) {
    throw new CutoverTransitionError(
      `CAS conflict transitioning "${scope}" from draining (epoch=${expectedEpoch}) to fenced_only`,
      { code: 'CUTOVER_TRANSITION_CONFLICT', status: 409 }
    );
  }

  const validated = validateCutoverRecord(updated, scope);
  await advanceDurableMarker({
    markerStore: mStore,
    scope,
    mode: CUTOVER_MODES.FENCED_ONLY,
    epoch: nextEpoch,
    updatedBy: actor,
    reason: safeReason,
    now
  });
  return validated;
}

async function registerWorkerCapability ({
  cutoverStore = null,
  markerStore = null,
  workerStore = null,
  workerId = runtime.workerId,
  scope = SCOPED_REPROVISION_SCOPE,
  role = runtime.workerRole,
  configs = null,
  supportsCutoverGuard = runtime.supportsCutoverGuard,
  guardVersion = runtime.guardVersion,
  status = 'active',
  now = new Date()
} = {}) {
  assertValidScope(scope);
  if (!ALLOWED_WORKER_ROLES.has(role)) {
    throw new CutoverCompatibilityError(`Invalid worker role "${role}"`, {
      code: 'INVALID_WORKER_ROLE',
      status: 400
    });
  }
  if (!ALLOWED_WORKER_STATUSES.has(status)) {
    throw new CutoverCompatibilityError(`Invalid worker status "${status}"`, {
      code: 'INVALID_WORKER_STATUS',
      status: 400
    });
  }
  const safeWorkerId = assertSafeOperatorString(workerId, 'workerId');
  const cfg = resolveConfigs(configs);
  const cStore = getCutoverStore(cutoverStore);
  const mStore = getMarkerStore(markerStore);
  const wStore = getWorkerStore(workerStore);
  if (!cStore || typeof cStore.findOneAndUpdate !== 'function') {
    throw new CutoverCompatibilityError(
      'Durable cutover store with findOneAndUpdate() is required for worker registration',
      { code: 'CUTOVER_STORE_UNAVAILABLE' }
    );
  }
  if (!mStore || typeof mStore.findOne !== 'function') {
    throw new CutoverCompatibilityError(
      'Durable cutover marker store with findOne() is required for worker registration',
      { code: 'CUTOVER_MARKER_STORE_UNAVAILABLE' }
    );
  }
  if (!wStore || typeof wStore.findOneAndUpdate !== 'function') {
    throw new CutoverCompatibilityError(
      'Durable worker capability store with findOneAndUpdate() is required',
      { code: 'WORKER_STORE_UNAVAILABLE' }
    );
  }

  const txDb = resolveSharedTransactionDb([cStore, mStore, wStore], {
    operationLabel: 'Worker capability registration',
    storeNames: 'DispatchCutoverState, DispatchCutoverMarker, and DispatchWorkerCapability',
    ErrorClass: CutoverCompatibilityError
  });

  for (let attempt = 1; attempt <= MAX_BASELINE_TXN_ATTEMPTS; attempt += 1) {
    let session = null;
    let txnError = null;
    let commitAttempted = false;
    let commitOutcome = null;

    try {
      try {
        session = await txDb.startSession();
      } catch (err) {
        const errMsg = err && err.message ? err.message : err;
        if (isTransactionUnsupportedError(err)) {
          throw new CutoverCompatibilityError(
            `Replica-set transactions are unsupported for worker registration of "${scope}": ` +
            `${errMsg}`,
            { code: 'CUTOVER_TRANSACTION_UNSUPPORTED', status: 503 }
          );
        }
        throw new CutoverCompatibilityError(
          `Failed to start MongoDB session for worker registration of "${scope}": ${errMsg}`,
          { code: 'CUTOVER_TRANSACTION_UNAVAILABLE', status: 503 }
        );
      }

      assertValidTransactionSession(session, { ErrorClass: CutoverCompatibilityError });

      try {
        session.startTransaction(BASELINE_TXN_OPTIONS);
      } catch (err) {
        const errMsg = err && err.message ? err.message : err;
        if (isTransactionUnsupportedError(err)) {
          throw new CutoverCompatibilityError(
            `Replica-set transactions are unsupported for worker registration of "${scope}": ` +
            `${errMsg}`,
            { code: 'CUTOVER_TRANSACTION_UNSUPPORTED', status: 503 }
          );
        }
        throw new CutoverCompatibilityError(
          `Failed to start replica-set transaction for worker registration of "${scope}": ` +
          `${errMsg}`,
          { code: 'CUTOVER_TRANSACTION_UNAVAILABLE', status: 503 }
        );
      }

      // Require a COMMITTED intact state+marker baseline AND write-lock the per-scope
      // DispatchCutoverState coordination document (upsert: false) inside this snapshot+majority
      // transaction before upserting DispatchWorkerCapability. Missing, uncommitted, partial, or
      // regressed baseline fails closed with NO worker row inserted.
      const stateDoc = await cStore.findOneAndUpdate(
        { scope },
        { $inc: { registrationSeq: 1 } },
        { new: true, session }
      );
      const markerDoc = await findOneRecord(mStore, { scope }, { session });

      if (!stateDoc) {
        if (markerDoc) {
          let validatedMarker;
          try {
            validatedMarker = validateMarkerRecord(markerDoc, scope, { updateHighWater: false });
          } catch (err) {
            throw new CutoverCompatibilityError(err.message, {
              code: err.code || 'CUTOVER_MARKER_INVALID',
              status: 503
            });
          }
          if (validatedMarker.highestEpoch > 0 || validatedMarker.highestRank > 0) {
            throw new CutoverCompatibilityError(
              `Refusing worker capability registration for "${scope}": DispatchCutoverState is ` +
              `missing after durable marker advanced to ${validatedMarker.highestMode} ` +
              `(epoch=${validatedMarker.highestEpoch})`,
              { code: 'CUTOVER_STATE_MISSING_AFTER_ADVANCE', status: 503 }
            );
          }
          throw new CutoverCompatibilityError(
            `Refusing worker capability registration for "${scope}": DispatchCutoverState is ` +
            'missing while durable monotonic marker exists (partial baseline)',
            { code: 'CUTOVER_STATE_MISSING_AFTER_INIT', status: 503 }
          );
        }

        const existingWorkers = await queryWorkers(wStore, { scope }, { session });
        if (Array.isArray(existingWorkers) && existingWorkers.length > 0) {
          throw new CutoverCompatibilityError(
            `Refusing worker capability registration for "${scope}": committed cutover baseline ` +
            `is missing while ${existingWorkers.length} DispatchWorkerCapability record(s) exist`,
            { code: 'CUTOVER_STATE_MISSING_WITH_WORKER_RECORDS', status: 503 }
          );
        }

        throw new CutoverCompatibilityError(
          `Refusing worker capability registration for "${scope}": committed intact cutover ` +
          'baseline (DispatchCutoverState + DispatchCutoverMarker) is not initialized; run ' +
          'initializeCutoverState first',
          { code: 'CUTOVER_BASELINE_UNINITIALIZED', status: 503 }
        );
      }

      let validatedState;
      try {
        validatedState = validateCutoverRecord(stateDoc, scope, { updateHighWater: false });
      } catch (err) {
        throw new CutoverCompatibilityError(err.message, {
          code: err.code || 'CUTOVER_STATE_INVALID',
          status: 503
        });
      }

      if (!markerDoc) {
        throw new CutoverCompatibilityError(
          `Refusing worker capability registration for "${scope}": durable monotonic cutover ` +
          `marker is missing while DispatchCutoverState is ${validatedState.mode} ` +
          `(epoch=${validatedState.epoch}); partial baseline cannot accept worker registration`,
          { code: 'CUTOVER_MARKER_MISSING', status: 503 }
        );
      }

      let validatedMarker;
      try {
        validatedMarker = validateMarkerRecord(markerDoc, scope, { updateHighWater: false });
      } catch (err) {
        throw new CutoverCompatibilityError(err.message, {
          code: err.code || 'CUTOVER_MARKER_INVALID',
          status: 503
        });
      }

      if (
        validatedState.epoch < validatedMarker.highestEpoch ||
        validatedState.rank < validatedMarker.highestRank
      ) {
        throw new CutoverCompatibilityError(
          `Refusing worker capability registration for "${scope}": DispatchCutoverState ` +
          `(${validatedState.mode}, epoch=${validatedState.epoch}) regressed below durable ` +
          `marker (${validatedMarker.highestMode}, epoch=${validatedMarker.highestEpoch})`,
          { code: 'CUTOVER_MONOTONICITY_MARKER_VIOLATION', status: 503 }
        );
      }

      const prevHighWater = highWaterByScope.get(scope);
      if (
        prevHighWater &&
        (validatedState.epoch < prevHighWater.epoch || validatedState.rank < prevHighWater.rank)
      ) {
        throw new CutoverCompatibilityError(
          `Refusing worker capability registration for "${scope}": durable cutover state ` +
          `(${validatedState.mode}, epoch=${validatedState.epoch}) regressed below observed ` +
          `(${prevHighWater.mode}, epoch=${prevHighWater.epoch})`,
          { code: 'CUTOVER_MONOTONICITY_VIOLATION', status: 503 }
        );
      }

      const priorWorkerMatches = await queryWorkers(
        wStore,
        { workerId: safeWorkerId },
        { session }
      );
      const priorWorker = Array.isArray(priorWorkerMatches) && priorWorkerMatches.length > 0
        ? priorWorkerMatches[0]
        : null;
      if (
        priorWorker &&
        Number.isInteger(priorWorker.observedCutoverEpoch) &&
        priorWorker.observedCutoverEpoch > validatedState.epoch
      ) {
        throw new CutoverCompatibilityError(
          `Refusing worker capability registration for "${safeWorkerId}": durable epoch ` +
          `(${validatedState.epoch}) regressed below worker observedCutoverEpoch ` +
          `(${priorWorker.observedCutoverEpoch})`,
          { code: 'CUTOVER_MONOTONICITY_VIOLATION', status: 503 }
        );
      }
      const nextHeartbeatSeq = priorWorker && Number.isInteger(priorWorker.heartbeatSeq)
        ? priorWorker.heartbeatSeq + 1
        : 1;

      const registered = await wStore.findOneAndUpdate(
        { workerId: safeWorkerId },
        {
          $setOnInsert: {
            workerId: safeWorkerId,
            processStartedAt: now
          },
          $set: {
            scope,
            role,
            supportsCutoverGuard: supportsCutoverGuard === true,
            guardVersion: Number.isInteger(guardVersion) && guardVersion >= 0 ? guardVersion : 0,
            cutoverGuardEnabled: isCutoverGuardFlagEnabled(cfg),
            preDispatchFenceEnabled: Boolean(cfg.get('brokerPreDispatchFenceEnabled', 'boolean')),
            outboxRelayEnabled: Boolean(cfg.get('brokerOutboxRelayEnabled', 'boolean')),
            observedCutoverMode: validatedState.mode,
            observedCutoverEpoch: validatedState.epoch,
            heartbeatSeq: nextHeartbeatSeq,
            lastHeartbeatAt: now,
            status,
            stoppedAt: status === 'stopped' ? now : null,
            stoppedCleanly: status === 'stopped',
            stopReason: status === 'stopped' ? 'registered_stopped' : '',
            updatedAt: now
          }
        },
        { upsert: true, new: true, session }
      );

      commitAttempted = true;
      commitOutcome = await commitSessionWithRetry(session);

      if (commitOutcome.committed) {
        validateCutoverRecord(stateDoc, scope, { updateHighWater: true });
        validateMarkerRecord(markerDoc, scope, { updateHighWater: true });
        return registered;
      }
    } catch (err) {
      if (!commitAttempted) {
        await safeAbortTransaction(session);
      }
      txnError = err;
    } finally {
      await safeEndSession(session);
    }

    if (commitAttempted && commitOutcome && !commitOutcome.committed) {
      const commitErr = commitOutcome.error;
      if (!commitOutcome.sawUnknownCommitResult && isTransactionUnsupportedError(commitErr)) {
        const errMsg = commitErr && commitErr.message ? commitErr.message : commitErr;
        throw new CutoverCompatibilityError(
          `Replica-set transactions are required for worker registration of "${scope}" (${errMsg})`,
          { code: 'CUTOVER_TRANSACTION_UNSUPPORTED', status: 503 }
        );
      }
      if (
        !commitOutcome.sawUnknownCommitResult &&
        commitOutcome.attempts === 1 &&
        isTransientTransactionError(commitErr)
      ) {
        if (attempt < MAX_BASELINE_TXN_ATTEMPTS) {
          await new Promise((resolve) => setTimeout(resolve, 10 * attempt));
          continue;
        }
        const errMsg = commitErr && commitErr.message ? commitErr.message : commitErr;
        throw new CutoverCompatibilityError(
          `Worker capability registration for "${scope}" hit repeated transient conflicts: ` +
          `${errMsg}`,
          { code: 'CUTOVER_WORKER_REGISTRATION_CONFLICT', status: 503 }
        );
      }
      const errMsg = commitErr && commitErr.message ? commitErr.message : commitErr;
      throw new CutoverCompatibilityError(
        `Worker capability registration commit outcome is unknown for "${scope}" after ` +
        `${commitOutcome.attempts} commit attempt(s) on the same session (${errMsg}); ` +
        'cannot claim rollback',
        { code: 'CUTOVER_WORKER_REGISTRATION_COMMIT_UNKNOWN', status: 503 }
      );
    }

    if (
      txnError instanceof CutoverCompatibilityError ||
      txnError instanceof CutoverAdmissionError
    ) {
      throw txnError;
    }

    if (isTransactionUnsupportedError(txnError)) {
      const errMsg = txnError && txnError.message ? txnError.message : txnError;
      throw new CutoverCompatibilityError(
        `Replica-set transactions are required for worker registration of "${scope}" (${errMsg})`,
        { code: 'CUTOVER_TRANSACTION_UNSUPPORTED', status: 503 }
      );
    }

    if (isTransientTransactionError(txnError)) {
      if (attempt < MAX_BASELINE_TXN_ATTEMPTS) {
        await new Promise((resolve) => setTimeout(resolve, 10 * attempt));
        continue;
      }
      const errMsg = txnError && txnError.message ? txnError.message : txnError;
      throw new CutoverCompatibilityError(
        `Worker capability registration for "${scope}" hit repeated transient conflicts: ${errMsg}`,
        { code: 'CUTOVER_WORKER_REGISTRATION_CONFLICT', status: 503 }
      );
    }

    const errMsg = txnError && txnError.message ? txnError.message : txnError;
    throw new CutoverCompatibilityError(
      `Worker capability registration transaction aborted before commit for "${scope}": ${errMsg}`,
      { code: 'CUTOVER_WORKER_REGISTRATION_ABORTED', status: 503 }
    );
  }
}

async function heartbeatWorkerCapability ({
  cutoverStore = null,
  markerStore = null,
  workerStore = null,
  workerId = runtime.workerId,
  scope = SCOPED_REPROVISION_SCOPE,
  role = runtime.workerRole,
  configs = null,
  supportsCutoverGuard = runtime.supportsCutoverGuard,
  guardVersion = runtime.guardVersion,
  now = new Date()
} = {}) {
  assertValidScope(scope);
  if (!ALLOWED_WORKER_ROLES.has(role)) {
    throw new CutoverCompatibilityError(`Invalid worker role "${role}"`, {
      code: 'INVALID_WORKER_ROLE',
      status: 400
    });
  }
  const safeWorkerId = assertSafeOperatorString(workerId, 'workerId');
  const cfg = resolveConfigs(configs);
  if (!isCutoverGuardFlagEnabled(cfg)) {
    throw new CutoverCompatibilityError(
      `Refusing worker capability heartbeat for "${scope}": brokerCutoverGuardEnabled is false`,
      { code: 'CUTOVER_GUARD_DISABLED', status: 503 }
    );
  }

  const wStore = getWorkerStore(workerStore);
  if (!wStore || typeof wStore.findOneAndUpdate !== 'function') {
    throw new CutoverCompatibilityError(
      'Durable worker capability store with findOneAndUpdate() is required',
      { code: 'WORKER_STORE_UNAVAILABLE' }
    );
  }

  // Always verify intact durable baseline + monotonic marker BEFORE writing heartbeat;
  // NEVER automatically transition cutover mode or epoch.
  let state;
  try {
    state = await readCutoverState({
      cutoverStore,
      markerStore,
      workerStore: wStore,
      scope,
      updateHighWater: true
    });
  } catch (err) {
    throw new CutoverCompatibilityError(err.message, {
      code: err.code || 'CUTOVER_STATE_INVALID',
      status: 503
    });
  }

  const localGuardVersion = Number.isInteger(guardVersion) && guardVersion >= 0 ? guardVersion : 0;
  if (supportsCutoverGuard !== true || localGuardVersion < state.minGuardVersion) {
    throw new CutoverCompatibilityError(
      `Refusing worker capability heartbeat for "${scope}": guard version incompatible ` +
      `(supports=${supportsCutoverGuard}, version=${localGuardVersion}, ` +
      `required=${state.minGuardVersion})`,
      { code: 'LOCAL_WORKER_GUARD_INCOMPATIBLE', status: 503 }
    );
  }
  if (state.mode === CUTOVER_MODES.FENCED_ONLY && !isFencedOutboxFlagsEnabled(cfg)) {
    throw new CutoverCompatibilityError(
      `Refusing worker capability heartbeat for "${scope}" in fenced_only ` +
      `(epoch=${state.epoch}): fence/relay flags reversed OFF`,
      { code: 'FENCED_FLAGS_REVERSED_IN_FENCED_ONLY', status: 503 }
    );
  }

  // Monotonic CAS: never upsert an unregistered worker, never resurrect a stopped worker,
  // and never allow observedCutoverEpoch to regress below previously persisted epoch.
  const updated = await wStore.findOneAndUpdate(
    {
      workerId: safeWorkerId,
      scope,
      status: { $ne: 'stopped' },
      $or: [
        { observedCutoverEpoch: { $exists: false } },
        { observedCutoverEpoch: null },
        { observedCutoverEpoch: { $lte: state.epoch } }
      ]
    },
    {
      $inc: { heartbeatSeq: 1 },
      $set: {
        role,
        supportsCutoverGuard: true,
        guardVersion: localGuardVersion,
        cutoverGuardEnabled: true,
        preDispatchFenceEnabled: Boolean(cfg.get('brokerPreDispatchFenceEnabled', 'boolean')),
        outboxRelayEnabled: Boolean(cfg.get('brokerOutboxRelayEnabled', 'boolean')),
        observedCutoverMode: state.mode,
        observedCutoverEpoch: state.epoch,
        lastHeartbeatAt: now,
        status: 'active',
        updatedAt: now
      }
    },
    { new: true }
  );

  if (!updated) {
    let existing = null;
    try {
      const found = await queryWorkers(wStore, { workerId: safeWorkerId });
      existing = Array.isArray(found) && found.length > 0 ? found[0] : null;
    } catch {
      existing = null;
    }
    if (!existing) {
      throw new CutoverCompatibilityError(
        `Worker capability "${safeWorkerId}" is not registered for "${scope}"; ` +
        'never heartbeat before baseline registration',
        { code: 'WORKER_CAPABILITY_NOT_REGISTERED', status: 503 }
      );
    }
    if (existing.status === 'stopped') {
      throw new CutoverCompatibilityError(
        `Worker capability "${safeWorkerId}" is already marked stopped for "${scope}"`,
        { code: 'WORKER_ALREADY_STOPPED', status: 503 }
      );
    }
    if (
      Number.isInteger(existing.observedCutoverEpoch) &&
      existing.observedCutoverEpoch > state.epoch
    ) {
      throw new CutoverCompatibilityError(
        `Monotonic cutover violation on heartbeat for "${safeWorkerId}": durable epoch ` +
        `${state.epoch} regressed below observedCutoverEpoch ${existing.observedCutoverEpoch}`,
        { code: 'CUTOVER_MONOTONICITY_VIOLATION', status: 503 }
      );
    }
    throw new CutoverCompatibilityError(
      `Worker capability heartbeat CAS failed for "${safeWorkerId}" in "${scope}"`,
      { code: 'WORKER_HEARTBEAT_CONFLICT', status: 503 }
    );
  }

  return {
    worker: updated,
    mode: state.mode,
    epoch: state.epoch,
    heartbeatSeq: updated.heartbeatSeq,
    lastHeartbeatAt: updated.lastHeartbeatAt
  };
}

async function markWorkerCapabilityStopped ({
  workerStore = null,
  workerId = runtime.workerId,
  scope = SCOPED_REPROVISION_SCOPE,
  configs = null,
  relayDrained = false,
  queuesDrained = false,
  reason = 'graceful_shutdown',
  now = new Date()
} = {}) {
  assertValidScope(scope);
  const safeWorkerId = assertSafeOperatorString(workerId, 'workerId');
  const safeReason = assertSafeOperatorString(reason, 'reason', 256);
  const cfg = resolveConfigs(configs);
  if (!isCutoverGuardFlagEnabled(cfg)) {
    throw new CutoverCompatibilityError(
      `Refusing stopped transition for "${safeWorkerId}": brokerCutoverGuardEnabled is false`,
      { code: 'CUTOVER_GUARD_DISABLED', status: 503 }
    );
  }
  if (relayDrained !== true || queuesDrained !== true) {
    throw new CutoverCompatibilityError(
      `Refusing to mark worker "${safeWorkerId}" stopped: relay and broker queues must both ` +
      `be fully drained first (relayDrained=${Boolean(relayDrained)}, ` +
      `queuesDrained=${Boolean(queuesDrained)}); capability remains active/unknown and ` +
      'requires operator review',
      {
        code: 'WORKER_STOP_REQUIRES_FULL_DRAIN',
        status: 409,
        details: {
          scope,
          workerId: safeWorkerId,
          relayDrained: Boolean(relayDrained),
          queuesDrained: Boolean(queuesDrained),
          requiresOperatorReview: true
        }
      }
    );
  }

  const wStore = getWorkerStore(workerStore);
  if (!wStore || typeof wStore.findOneAndUpdate !== 'function') {
    throw new CutoverCompatibilityError(
      'Durable worker capability store with findOneAndUpdate() is required',
      { code: 'WORKER_STORE_UNAVAILABLE' }
    );
  }

  // Explicit stopped transition ONLY — NEVER modifies DispatchCutoverState or DispatchCutoverMarker
  const updated = await wStore.findOneAndUpdate(
    { workerId: safeWorkerId, scope },
    {
      $set: {
        status: 'stopped',
        stoppedAt: now,
        stoppedCleanly: true,
        stopReason: safeReason,
        updatedAt: now
      }
    },
    { new: true }
  );

  if (!updated) {
    throw new CutoverCompatibilityError(
      `Cannot mark unregistered worker "${safeWorkerId}" stopped for "${scope}"`,
      { code: 'WORKER_CAPABILITY_NOT_REGISTERED', status: 503 }
    );
  }

  return {
    transitioned: true,
    worker: updated,
    workerId: safeWorkerId,
    stoppedAt: now,
    stopReason: safeReason
  };
}

async function validateStartupCompatibility ({
  cutoverStore = null,
  markerStore = null,
  workerStore = null,
  configs = null,
  scope = SCOPED_REPROVISION_SCOPE,
  localWorker = null,
  expectedWorkerIds = null
} = {}) {
  assertValidScope(scope);
  const cfg = resolveConfigs(configs);
  const guardEnabled = isCutoverGuardFlagEnabled(cfg);
  const supportsGuard = localWorker && typeof localWorker.supportsCutoverGuard === 'boolean'
    ? localWorker.supportsCutoverGuard
    : runtime.supportsCutoverGuard;
  const localGuardVersion = localWorker && Number.isInteger(localWorker.guardVersion)
    ? localWorker.guardVersion
    : runtime.guardVersion;

  if (!guardEnabled) {
    let existing;
    try {
      existing = await readCutoverState({
        cutoverStore,
        markerStore,
        workerStore,
        scope,
        updateHighWater: true
      });
    } catch (err) {
      startupCompatibilityByScope.delete(scope);
      throw new CutoverCompatibilityError(err.message, {
        code: err.code || 'CUTOVER_STATE_INVALID',
        details: { scope, guardEnabled: false }
      });
    }
    if (existing.mode !== CUTOVER_MODES.LEGACY || existing.epoch > 0) {
      startupCompatibilityByScope.delete(scope);
      throw new CutoverCompatibilityError(
        `Refusing startup for "${scope}": durable cutover state is already ` +
        `${existing.mode} (epoch=${existing.epoch}), but brokerCutoverGuardEnabled is false`,
        {
          code: 'CUTOVER_GUARD_DISABLED_AFTER_CUTOVER',
          details: { scope, mode: existing.mode, epoch: existing.epoch }
        }
      );
    }
    const result = {
      compatible: true,
      guardActive: false,
      mode: existing.mode,
      epoch: existing.epoch,
      baselineInitialized: true
    };
    startupCompatibilityByScope.set(scope, { ...result, validated: true });
    return result;
  }

  let state;
  try {
    state = await readCutoverState({
      cutoverStore,
      markerStore,
      workerStore,
      scope,
      updateHighWater: true
    });
  } catch (err) {
    startupCompatibilityByScope.delete(scope);
    throw new CutoverCompatibilityError(err.message, {
      code: err.code || 'CUTOVER_STATE_INVALID'
    });
  }

  if (supportsGuard !== true || localGuardVersion < state.minGuardVersion) {
    startupCompatibilityByScope.delete(scope);
    throw new CutoverCompatibilityError(
      `Refusing startup for "${scope}": worker does not satisfy required cutover guard ` +
      `version (supports=${supportsGuard}, version=${localGuardVersion}, ` +
      `required=${state.minGuardVersion})`,
      {
        code: 'LOCAL_WORKER_GUARD_INCOMPATIBLE',
        details: { scope, supportsGuard, localGuardVersion, required: state.minGuardVersion }
      }
    );
  }

  if (state.mode === CUTOVER_MODES.FENCED_ONLY) {
    if (!isFencedOutboxFlagsEnabled(cfg)) {
      startupCompatibilityByScope.delete(scope);
      throw new CutoverCompatibilityError(
        `Refusing startup for "${scope}" in fenced_only (epoch=${state.epoch}): ` +
        'both brokerPreDispatchFenceEnabled and brokerOutboxRelayEnabled must be true',
        {
          code: 'FENCED_FLAGS_REVERSED_IN_FENCED_ONLY',
          details: {
            scope,
            mode: state.mode,
            epoch: state.epoch,
            brokerPreDispatchFenceEnabled: Boolean(
              cfg.get('brokerPreDispatchFenceEnabled', 'boolean')
            ),
            brokerOutboxRelayEnabled: Boolean(cfg.get('brokerOutboxRelayEnabled', 'boolean'))
          }
        }
      );
    }

    const effectiveExpectedWorkerIds = expectedWorkerIds !== null && expectedWorkerIds !== undefined
      ? expectedWorkerIds
      : (state.quiescenceGate ? state.quiescenceGate.expectedNewWorkerIds : null);
    const effectiveExpectedOldWorkerIds =
      state.quiescenceGate ? state.quiescenceGate.expectedOldWorkerIds : null;

    let fleet;
    try {
      fleet = await assertAllWorkersSupportGuard({
        workerStore,
        scope,
        minGuardVersion: state.minGuardVersion,
        requireFencedFlags: true,
        expectedWorkerIds: effectiveExpectedWorkerIds,
        expectedOldWorkerIds: effectiveExpectedOldWorkerIds
      });
    } catch (err) {
      startupCompatibilityByScope.delete(scope);
      throw err;
    }

    const result = {
      compatible: true,
      guardActive: true,
      mode: state.mode,
      epoch: state.epoch,
      verifiedWorkers: fleet.verifiedCount
    };
    startupCompatibilityByScope.set(scope, { ...result, validated: true });
    return result;
  }

  const result = {
    compatible: true,
    guardActive: true,
    mode: state.mode,
    epoch: state.epoch
  };
  startupCompatibilityByScope.set(scope, { ...result, validated: true });
  return result;
}

async function ensureStartupCompatibilityValidated ({
  cutoverStore = null,
  markerStore = null,
  workerStore = null,
  configs = null,
  scope = SCOPED_REPROVISION_SCOPE,
  localWorker = null,
  expectedWorkerIds = null
} = {}) {
  assertValidScope(scope);
  const cfg = resolveConfigs(configs);
  // Always re-read durable cutover state + monotonic marker rather than trusting an
  // indefinitely cached startup decision that could mask post-startup deletion, restore,
  // or cutover advance.
  return validateStartupCompatibility({
    cutoverStore,
    markerStore,
    workerStore,
    configs: cfg,
    scope,
    localWorker,
    expectedWorkerIds
  });
}

async function assertProducerAdmission ({
  mode = 'legacy',
  configs = null,
  cutoverStore = null,
  markerStore = null,
  workerStore = null,
  scope = SCOPED_REPROVISION_SCOPE
} = {}) {
  assertValidScope(scope);
  const cfg = resolveConfigs(configs);
  const guardFlagOn = isCutoverGuardFlagEnabled(cfg);
  const engaged = isCutoverGuardEngaged(cfg, scope);

  if (!engaged) {
    const existing = await readCutoverState({
      cutoverStore,
      markerStore,
      workerStore,
      scope,
      updateHighWater: true
    });
    if (existing.mode !== CUTOVER_MODES.LEGACY || existing.epoch > 0) {
      throw new CutoverAdmissionError(
        `Producer (${mode}) for "${scope}" blocked: durable cutover state already advanced to ` +
        `${existing.mode} (epoch=${existing.epoch}), but brokerCutoverGuardEnabled is false`,
        {
          code: 'CUTOVER_GUARD_DISABLED_AFTER_CUTOVER',
          status: 409,
          cutoverMode: existing.mode,
          cutoverEpoch: existing.epoch,
          phase: 'producer_start'
        }
      );
    }
    return {
      allowed: true,
      guardActive: false,
      cutoverMode: existing.mode,
      epoch: existing.epoch
    };
  }

  const state = await readCutoverState({ cutoverStore, markerStore, workerStore, scope });

  if (mode === 'legacy') {
    if (state.mode !== CUTOVER_MODES.LEGACY || state.epoch !== 0) {
      throw new CutoverAdmissionError(
        `Legacy ${scope} producer blocked by monotonic cutover barrier ` +
        `(mode=${state.mode}, epoch=${state.epoch})`,
        {
          code: 'CUTOVER_LEGACY_PRODUCER_BLOCKED',
          status: 409,
          cutoverMode: state.mode,
          cutoverEpoch: state.epoch,
          phase: 'producer_start'
        }
      );
    }
    return { allowed: true, guardActive: true, cutoverMode: state.mode, epoch: state.epoch };
  }

  if (mode === 'fenced') {
    if (!guardFlagOn) {
      throw new CutoverAdmissionError(
        `Fenced ${scope} producer blocked: brokerCutoverGuardEnabled reversed OFF after cutover ` +
        `(mode=${state.mode}, epoch=${state.epoch})`,
        {
          code: 'CUTOVER_GUARD_DISABLED_AFTER_CUTOVER',
          status: 409,
          cutoverMode: state.mode,
          cutoverEpoch: state.epoch,
          phase: 'producer_start'
        }
      );
    }
    if (state.mode !== CUTOVER_MODES.FENCED_ONLY) {
      throw new CutoverAdmissionError(
        `Fenced ${scope} producer blocked until cutover completes draining/quiescence gate ` +
        `(current mode=${state.mode}, epoch=${state.epoch})`,
        {
          code: 'CUTOVER_FENCED_PRODUCER_BLOCKED',
          status: 409,
          cutoverMode: state.mode,
          cutoverEpoch: state.epoch,
          phase: 'producer_start'
        }
      );
    }
    if (!isFencedOutboxFlagsEnabled(cfg)) {
      throw new CutoverAdmissionError(
        `Fenced ${scope} producer blocked: fence/relay flags disabled during fenced_only ` +
        `(epoch=${state.epoch})`,
        {
          code: 'CUTOVER_FLAGS_REVERSED',
          status: 409,
          cutoverMode: state.mode,
          cutoverEpoch: state.epoch,
          phase: 'producer_start'
        }
      );
    }
    return { allowed: true, guardActive: true, cutoverMode: state.mode, epoch: state.epoch };
  }

  throw new CutoverAdmissionError(`Unknown producer mode "${mode}"`, {
    code: 'INVALID_PRODUCER_MODE',
    status: 400
  });
}

async function assertLegacyProducerPreEnqueue ({
  configs = null,
  cutoverStore = null,
  markerStore = null,
  workerStore = null,
  expectedEpoch = null,
  scope = SCOPED_REPROVISION_SCOPE,
  tunnelId = null,
  operationId = null,
  side = null
} = {}) {
  assertValidScope(scope);
  const cfg = resolveConfigs(configs);
  const engaged = isCutoverGuardEngaged(cfg, scope);

  if (!engaged) {
    const existing = await readCutoverState({
      cutoverStore,
      markerStore,
      workerStore,
      scope,
      updateHighWater: true
    });
    if (existing.mode !== CUTOVER_MODES.LEGACY || existing.epoch > 0) {
      throw new CutoverAdmissionError(
        `Legacy ${scope} queue save blocked by monotonic cutover barrier ` +
        `(mode=${existing.mode}, epoch=${existing.epoch}, tunnelId=${tunnelId || 'n/a'}, ` +
        `opId=${operationId || 'n/a'}, side=${side || 'n/a'})`,
        {
          code: 'CUTOVER_LEGACY_PRE_ENQUEUE_BLOCKED',
          status: 409,
          cutoverMode: existing.mode,
          cutoverEpoch: existing.epoch,
          phase: 'pre_queue_save'
        }
      );
    }
    return {
      allowed: true,
      guardActive: false,
      cutoverMode: existing.mode,
      epoch: existing.epoch
    };
  }

  const state = await readCutoverState({ cutoverStore, markerStore, workerStore, scope });
  if (
    state.mode !== CUTOVER_MODES.LEGACY ||
    state.epoch !== 0 ||
    (expectedEpoch !== null && state.epoch !== expectedEpoch)
  ) {
    throw new CutoverAdmissionError(
      `Legacy ${scope} queue save blocked by monotonic cutover barrier ` +
      `(mode=${state.mode}, epoch=${state.epoch}, tunnelId=${tunnelId || 'n/a'}, ` +
      `opId=${operationId || 'n/a'}, side=${side || 'n/a'})`,
      {
        code: 'CUTOVER_LEGACY_PRE_ENQUEUE_BLOCKED',
        status: 409,
        cutoverMode: state.mode,
        cutoverEpoch: state.epoch,
        phase: 'pre_queue_save'
      }
    );
  }
  return { allowed: true, guardActive: true, cutoverMode: state.mode, epoch: state.epoch };
}

async function assertLegacyConsumerAdmission ({
  configs = null,
  cutoverStore = null,
  markerStore = null,
  workerStore = null,
  job = null,
  phase = 'pre_dispatch',
  taskIndex = 0,
  sentTaskCount = 0,
  expectedEpoch = null,
  scope = SCOPED_REPROVISION_SCOPE
} = {}) {
  assertValidScope(scope);
  const cfg = resolveConfigs(configs);
  const engaged = isCutoverGuardEngaged(cfg, scope);

  if (!engaged) {
    const existing = await readCutoverState({
      cutoverStore,
      markerStore,
      workerStore,
      scope,
      updateHighWater: true
    });
    if (existing.mode !== CUTOVER_MODES.LEGACY || existing.epoch > 0) {
      const jobId = job && job.id != null ? String(job.id) : 'n/a';
      throw new CutoverAdmissionError(
        `Legacy ${scope} broker dispatch blocked by monotonic cutover barrier ` +
        `(phase=${phase}, mode=${existing.mode}, epoch=${existing.epoch}, ` +
        `jobId=${jobId}, taskIndex=${taskIndex}, sentTaskCount=${sentTaskCount})`,
        {
          code: 'CUTOVER_LEGACY_CONSUMER_BLOCKED',
          status: 409,
          cutoverMode: existing.mode,
          cutoverEpoch: existing.epoch,
          phase,
          sentTaskCount
        }
      );
    }
    return {
      allowed: true,
      guardActive: false,
      cutoverMode: existing.mode,
      epoch: existing.epoch
    };
  }

  const state = await readCutoverState({ cutoverStore, markerStore, workerStore, scope });
  if (
    state.mode !== CUTOVER_MODES.LEGACY ||
    state.epoch !== 0 ||
    (expectedEpoch !== null && state.epoch !== expectedEpoch)
  ) {
    const jobId = job && job.id != null ? String(job.id) : 'n/a';
    throw new CutoverAdmissionError(
      `Legacy ${scope} broker dispatch blocked by monotonic cutover barrier ` +
      `(phase=${phase}, mode=${state.mode}, epoch=${state.epoch}, ` +
      `jobId=${jobId}, taskIndex=${taskIndex}, sentTaskCount=${sentTaskCount})`,
      {
        code: 'CUTOVER_LEGACY_CONSUMER_BLOCKED',
        status: 409,
        cutoverMode: state.mode,
        cutoverEpoch: state.epoch,
        phase,
        sentTaskCount
      }
    );
  }

  return { allowed: true, guardActive: true, cutoverMode: state.mode, epoch: state.epoch };
}

async function assertFencedConsumerAdmission ({
  configs = null,
  cutoverStore = null,
  markerStore = null,
  workerStore = null,
  fence = null,
  phase = 'pre_dispatch',
  taskIndex = 0,
  sentTaskCount = 0,
  scope = SCOPED_REPROVISION_SCOPE
} = {}) {
  assertValidScope(scope);
  if (fence && !isScopedFencedReprovisionFence(fence)) {
    return { allowed: true, guardActive: false, cutoverMode: null, epoch: null };
  }
  const cfg = resolveConfigs(configs);
  const guardFlagOn = isCutoverGuardFlagEnabled(cfg);
  const engaged = isCutoverGuardEngaged(cfg, scope);

  if (!engaged) {
    const existing = await readCutoverState({
      cutoverStore,
      markerStore,
      workerStore,
      scope,
      updateHighWater: true
    });
    if (existing.mode !== CUTOVER_MODES.LEGACY || existing.epoch > 0) {
      throw new CutoverAdmissionError(
        `Fenced ${scope} broker dispatch blocked: durable cutover state already advanced to ` +
        `${existing.mode} (epoch=${existing.epoch}), but brokerCutoverGuardEnabled is false`,
        {
          code: 'CUTOVER_GUARD_DISABLED_AFTER_CUTOVER',
          status: 409,
          cutoverMode: existing.mode,
          cutoverEpoch: existing.epoch,
          phase,
          sentTaskCount
        }
      );
    }
    return {
      allowed: true,
      guardActive: false,
      cutoverMode: existing.mode,
      epoch: existing.epoch
    };
  }

  const state = await readCutoverState({ cutoverStore, markerStore, workerStore, scope });
  if (!guardFlagOn) {
    throw new CutoverAdmissionError(
      `Fenced ${scope} broker dispatch blocked: brokerCutoverGuardEnabled reversed OFF ` +
      `(phase=${phase}, mode=${state.mode}, epoch=${state.epoch}, taskIndex=${taskIndex})`,
      {
        code: 'CUTOVER_GUARD_DISABLED_AFTER_CUTOVER',
        status: 409,
        cutoverMode: state.mode,
        cutoverEpoch: state.epoch,
        phase,
        sentTaskCount
      }
    );
  }
  if (state.mode !== CUTOVER_MODES.FENCED_ONLY) {
    throw new CutoverAdmissionError(
      `Fenced ${scope} broker dispatch blocked until cutover reaches fenced_only ` +
      `(phase=${phase}, mode=${state.mode}, epoch=${state.epoch}, taskIndex=${taskIndex})`,
      {
        code: 'CUTOVER_FENCED_CONSUMER_BLOCKED',
        status: 409,
        cutoverMode: state.mode,
        cutoverEpoch: state.epoch,
        phase,
        sentTaskCount
      }
    );
  }
  if (!isFencedOutboxFlagsEnabled(cfg)) {
    throw new CutoverAdmissionError(
      `Fenced ${scope} broker dispatch blocked: fence/relay flags reversed OFF ` +
      `(phase=${phase}, epoch=${state.epoch}, taskIndex=${taskIndex})`,
      {
        code: 'CUTOVER_FLAGS_REVERSED',
        status: 409,
        cutoverMode: state.mode,
        cutoverEpoch: state.epoch,
        phase,
        sentTaskCount
      }
    );
  }

  return { allowed: true, guardActive: true, cutoverMode: state.mode, epoch: state.epoch };
}

module.exports = {
  SCOPED_REPROVISION_SCOPE,
  CUTOVER_GUARD_VERSION,
  CUTOVER_MODES,
  CUTOVER_MODE_RANK,
  CutoverAdmissionError,
  CutoverTransitionError,
  CutoverCompatibilityError,
  configureRuntime,
  resetRuntime,
  getCutoverStore,
  getMarkerStore,
  getWorkerStore,
  isCutoverGuardFlagEnabled,
  isFencedOutboxFlagsEnabled,
  getObservedHighWater,
  isStartupCompatibilityValidated,
  getWorkerLifecycleHealth,
  setWorkerLifecycleHealth,
  clearWorkerLifecycleHealth,
  assertWorkerHeartbeatHealthy,
  isCutoverGuardEngaged,
  hasMalformedOrFencedIndicator,
  isScopedLegacyReprovisionJob,
  isScopedFencedReprovisionFence,
  validateCutoverRecord,
  validateMarkerRecord,
  readCutoverMarker,
  readCutoverState,
  assertAllWorkersSupportGuard,
  initializeCutoverState,
  transitionToDraining,
  transitionToFencedOnly,
  registerWorkerCapability,
  heartbeatWorkerCapability,
  markWorkerCapabilityStopped,
  validateStartupCompatibility,
  ensureStartupCompatibilityValidated,
  assertProducerAdmission,
  assertLegacyProducerPreEnqueue,
  assertLegacyConsumerAdmission,
  assertFencedConsumerAdmission
};
