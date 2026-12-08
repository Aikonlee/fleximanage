// flexiWAN SD-WAN software - flexiEdge, flexiManage.
// For more information go to https://flexiwan.com
// Copyright (C) 2026  flexiWAN Ltd.

'use strict';

const cutoverGuard = require('./cutoverGuard');

const DEFAULT_HEARTBEAT_INTERVAL_MS = 10000;
const DEFAULT_HEARTBEAT_TIMEOUT_MS = 30000;
const DEFAULT_STOP_DRAIN_TIMEOUT_MS = 10000;

const PERMANENT_MONOTONIC_ERROR_CODES = new Set([
  'CUTOVER_MONOTONICITY_VIOLATION',
  'CUTOVER_MONOTONICITY_MARKER_VIOLATION',
  'CUTOVER_STATE_MISSING_AFTER_ADVANCE',
  'WORKER_ALREADY_STOPPED'
]);

class WorkerCapabilityLifecycle {
  constructor ({
    configs = null,
    cutoverStore = null,
    markerStore = null,
    workerStore = null,
    workerId = undefined,
    scope = cutoverGuard.SCOPED_REPROVISION_SCOPE,
    role = undefined,
    intervalMs = undefined,
    heartbeatTimeoutMs = undefined,
    stopDrainTimeoutMs = DEFAULT_STOP_DRAIN_TIMEOUT_MS,
    logger = null
  } = {}) {
    this.configs = configs;
    this.cutoverStore = cutoverStore;
    this.markerStore = markerStore;
    this.workerStore = workerStore;
    this.requestedWorkerId = workerId;
    this.workerId = workerId || null;
    this.scope = scope;
    this.role = role;
    this.intervalMs = intervalMs;
    this.heartbeatTimeoutMs = heartbeatTimeoutMs;
    this.stopDrainTimeoutMs = stopDrainTimeoutMs;
    this.logger = logger;

    this.handle = null;
    this.registered = false;
    this.stopping = false;
    this.draining = false;
    this.stopped = false;
    this.monotonicViolation = false;
    this.consecutiveFailures = 0;
    this.inFlightHeartbeat = null;
    this.stopPromise = null;
  }

  resolveIntervalMs () {
    const raw = this.intervalMs !== undefined
      ? this.intervalMs
      : (this.configs && typeof this.configs.get === 'function'
          ? this.configs.get('brokerWorkerHeartbeatIntervalMs', 'number')
          : DEFAULT_HEARTBEAT_INTERVAL_MS);
    const parsed = Number.isFinite(raw) ? raw : DEFAULT_HEARTBEAT_INTERVAL_MS;
    if (!Number.isSafeInteger(parsed) || parsed < 100) {
      throw new Error('Invalid worker capability heartbeat intervalMs');
    }
    return parsed;
  }

  resolveTimeoutMs (intervalMs) {
    const raw = this.heartbeatTimeoutMs !== undefined
      ? this.heartbeatTimeoutMs
      : (this.configs && typeof this.configs.get === 'function'
          ? this.configs.get('brokerWorkerHeartbeatTimeoutMs', 'number')
          : DEFAULT_HEARTBEAT_TIMEOUT_MS);
    const fallback = Math.max(DEFAULT_HEARTBEAT_TIMEOUT_MS, intervalMs * 2);
    const parsed = Number.isFinite(raw) ? raw : fallback;
    if (!Number.isSafeInteger(parsed) || parsed < intervalMs) {
      throw new Error('Invalid worker capability heartbeatTimeoutMs');
    }
    return parsed;
  }

  async start ({ now = new Date() } = {}) {
    if (!cutoverGuard.isCutoverGuardFlagEnabled(this.configs)) {
      return false;
    }
    if (this.stopping || this.stopped) {
      return false;
    }
    if (this.registered && this.handle !== null) {
      return true;
    }

    // Strict fail-closed invariant: NEVER register or heartbeat before durable baseline
    // compatibility validation has succeeded for this scope.
    if (!cutoverGuard.isStartupCompatibilityValidated(this.scope)) {
      throw new cutoverGuard.CutoverCompatibilityError(
        `Refusing worker capability registration for "${this.scope}": durable baseline ` +
        'compatibility has not been validated yet',
        { code: 'CUTOVER_BASELINE_NOT_VALIDATED', status: 503 }
      );
    }

    const intervalMs = this.resolveIntervalMs();
    const timeoutMs = this.resolveTimeoutMs(intervalMs);

    const regOpts = {
      cutoverStore: this.cutoverStore,
      markerStore: this.markerStore,
      workerStore: this.workerStore,
      scope: this.scope,
      configs: this.configs,
      status: 'active',
      now
    };
    if (this.requestedWorkerId !== undefined) {
      regOpts.workerId = this.requestedWorkerId;
    }
    if (this.role !== undefined) {
      regOpts.role = this.role;
    }

    const registered = await cutoverGuard.registerWorkerCapability(regOpts);
    this.workerId = registered && registered.workerId ? registered.workerId : this.workerId;
    this.registered = true;
    this.stopping = false;
    this.draining = false;
    this.stopped = false;
    this.monotonicViolation = false;
    this.consecutiveFailures = 0;

    const nowMs = now instanceof Date ? now.getTime() : Date.now();
    cutoverGuard.setWorkerLifecycleHealth(this.scope, {
      active: true,
      owner: this,
      workerId: this.workerId,
      registered: true,
      healthy: true,
      draining: false,
      stopped: false,
      requiresOperatorReview: false,
      observedMode: registered ? registered.observedCutoverMode : null,
      observedEpoch: registered && Number.isInteger(registered.observedCutoverEpoch)
        ? registered.observedCutoverEpoch
        : 0,
      heartbeatSeq: registered && Number.isInteger(registered.heartbeatSeq)
        ? registered.heartbeatSeq
        : 1,
      lastSuccessfulHeartbeatAt: nowMs,
      heartbeatTimeoutMs: timeoutMs,
      consecutiveFailures: 0,
      lastErrorCode: null,
      lastErrorMessage: null,
      monotonicViolation: false
    });

    this.handle = setInterval(() => {
      if (this.stopping || this.draining || this.stopped) {
        return;
      }
      this.runHeartbeatOnce().catch(() => {});
    }, intervalMs);
    if (typeof this.handle.unref === 'function') {
      this.handle.unref();
    }

    return true;
  }

  async runHeartbeatOnce ({ now = new Date() } = {}) {
    if (this.stopping || this.draining || this.stopped || !this.registered) {
      return { skipped: true, reason: 'not_active' };
    }
    if (!cutoverGuard.isCutoverGuardFlagEnabled(this.configs)) {
      return { skipped: true, reason: 'cutover_guard_disabled' };
    }
    if (this.inFlightHeartbeat !== null) {
      return { skipped: true, reason: 'already_running' };
    }

    const hbOpts = {
      cutoverStore: this.cutoverStore,
      markerStore: this.markerStore,
      workerStore: this.workerStore,
      scope: this.scope,
      configs: this.configs,
      now
    };
    if (this.workerId) {
      hbOpts.workerId = this.workerId;
    }
    if (this.role !== undefined) {
      hbOpts.role = this.role;
    }

    let hbResult = null;
    let hbError = null;

    const tracked = (async () => {
      try {
        hbResult = await cutoverGuard.heartbeatWorkerCapability(hbOpts);
        if (!this.stopping && !this.draining && !this.stopped && !this.monotonicViolation) {
          this.consecutiveFailures = 0;
          const nowMs = now instanceof Date ? now.getTime() : Date.now();
          const currentHealth = cutoverGuard.getWorkerLifecycleHealth(this.scope);
          if (currentHealth && currentHealth.owner === this) {
            cutoverGuard.setWorkerLifecycleHealth(this.scope, {
              healthy: true,
              observedMode: hbResult.mode,
              observedEpoch: hbResult.epoch,
              heartbeatSeq: hbResult.heartbeatSeq,
              lastSuccessfulHeartbeatAt: nowMs,
              consecutiveFailures: 0,
              lastErrorCode: null,
              lastErrorMessage: null
            });
          }
        }
      } catch (err) {
        hbError = err;
        this.consecutiveFailures += 1;
        const errCode = err && err.code ? err.code : 'WORKER_HEARTBEAT_DB_ERROR';
        const errMsg = err && err.message ? err.message : String(err);
        if (PERMANENT_MONOTONIC_ERROR_CODES.has(errCode)) {
          this.monotonicViolation = true;
        }
        const currentHealth = cutoverGuard.getWorkerLifecycleHealth(this.scope);
        if (currentHealth && currentHealth.owner === this) {
          cutoverGuard.setWorkerLifecycleHealth(this.scope, {
            healthy: false,
            consecutiveFailures: this.consecutiveFailures,
            lastErrorCode: errCode,
            lastErrorMessage: errMsg,
            monotonicViolation: this.monotonicViolation
          });
        }
        if (this.logger && typeof this.logger.error === 'function') {
          this.logger.error(
            'Worker capability DB heartbeat failed; failing closed before accepting new jobs',
            { params: { workerId: this.workerId, code: errCode, err: errMsg } }
          );
        }
      } finally {
        if (this.inFlightHeartbeat === tracked) {
          this.inFlightHeartbeat = null;
        }
      }
      return { result: hbResult, error: hbError };
    })();

    this.inFlightHeartbeat = tracked;
    await tracked;
    if (hbError) {
      throw hbError;
    }
    return hbResult;
  }

  beginDraining () {
    this.stopping = true;
    this.draining = true;
    if (this.handle !== null) {
      clearInterval(this.handle);
      this.handle = null;
    }
    const currentHealth = cutoverGuard.getWorkerLifecycleHealth(this.scope);
    if (currentHealth && currentHealth.owner === this) {
      cutoverGuard.setWorkerLifecycleHealth(this.scope, {
        draining: true
      });
    }
  }

  stop ({
    relayDrained = false,
    queuesDrained = false,
    drainTimeoutMs = this.stopDrainTimeoutMs,
    reason = 'graceful_shutdown',
    now = new Date()
  } = {}) {
    if (this.stopPromise !== null) {
      return this.stopPromise;
    }
    if (!Number.isFinite(drainTimeoutMs) || drainTimeoutMs < 0) {
      throw new Error('Invalid worker capability stop drainTimeoutMs');
    }

    this.beginDraining();

    const runStop = async () => {
      if (!this.registered) {
        const currentHealth = cutoverGuard.getWorkerLifecycleHealth(this.scope);
        if (currentHealth && currentHealth.owner === this) {
          cutoverGuard.clearWorkerLifecycleHealth(this.scope);
        }
        return {
          active: false,
          transitionedToStopped: false,
          status: 'unregistered',
          requiresOperatorReview: false
        };
      }

      const stopDeadline = Date.now() + drainTimeoutMs;

      // Wait for any in-flight heartbeat DB write to settle before attempting stopped transition,
      // bounded by drainTimeoutMs so shutdown cannot hang indefinitely.
      let heartbeatDrained = true;
      const inFlight = this.inFlightHeartbeat;
      if (inFlight) {
        let timer = null;
        const timeoutToken = { __hbDrainTimeout: true };
        try {
          const remainingMs = Math.max(0, stopDeadline - Date.now());
          const winner = await Promise.race([
            inFlight,
            new Promise((resolve) => {
              timer = setTimeout(() => resolve(timeoutToken), remainingMs);
            })
          ]);
          if (winner === timeoutToken && this.inFlightHeartbeat !== null) {
            heartbeatDrained = false;
          }
        } finally {
          if (timer !== null) {
            clearTimeout(timer);
            timer = null;
          }
        }
      }

      const relayOk = relayDrained === true;
      const queuesOk = queuesDrained === true;
      if (!relayOk || !queuesOk || !heartbeatDrained) {
        const incompleteReason = !relayOk
          ? 'relay_drain_incomplete'
          : (!queuesOk ? 'queue_drain_incomplete' : 'heartbeat_drain_incomplete');
        const currentHealth = cutoverGuard.getWorkerLifecycleHealth(this.scope);
        if (currentHealth && currentHealth.owner === this) {
          cutoverGuard.setWorkerLifecycleHealth(this.scope, {
            healthy: false,
            draining: true,
            stopped: false,
            requiresOperatorReview: true,
            lastErrorCode: 'WORKER_STOP_REQUIRES_OPERATOR_REVIEW',
            lastErrorMessage: incompleteReason
          });
        }
        if (this.logger && typeof this.logger.warn === 'function') {
          this.logger.warn(
            'Shutdown drain incomplete; leaving DispatchWorkerCapability active/unknown ' +
            'for operator review without marking stopped',
            {
              params: {
                workerId: this.workerId,
                relayDrained: relayOk,
                queuesDrained: queuesOk,
                heartbeatDrained,
                reason: incompleteReason
              }
            }
          );
        }
        return {
          active: true,
          transitionedToStopped: false,
          status: 'active_unknown',
          requiresOperatorReview: true,
          reason: incompleteReason,
          workerId: this.workerId,
          relayDrained: relayOk,
          queuesDrained: queuesOk,
          heartbeatDrained
        };
      }

      let stopWriteTimer = null;
      const stopWriteTimeoutToken = { __stopWriteTimeout: true };
      try {
        const remainingWriteMs = Math.max(0, stopDeadline - Date.now());
        const stopWritePromise = cutoverGuard.markWorkerCapabilityStopped({
          workerStore: this.workerStore,
          workerId: this.workerId,
          scope: this.scope,
          configs: this.configs,
          relayDrained: true,
          queuesDrained: true,
          reason,
          now
        });
        const stopOutcome = await Promise.race([
          stopWritePromise.then((stopRes) => ({ ok: true, stopRes })),
          new Promise((resolve) => {
            stopWriteTimer = setTimeout(() => resolve(stopWriteTimeoutToken), remainingWriteMs);
          })
        ]);
        if (stopOutcome === stopWriteTimeoutToken) {
          stopWritePromise.catch(() => {});
          const currentHealth = cutoverGuard.getWorkerLifecycleHealth(this.scope);
          if (currentHealth && currentHealth.owner === this) {
            cutoverGuard.setWorkerLifecycleHealth(this.scope, {
              healthy: false,
              draining: true,
              stopped: false,
              requiresOperatorReview: true,
              lastErrorCode: 'WORKER_STOP_DB_TIMEOUT',
              lastErrorMessage: 'Timed out writing stopped transition to DispatchWorkerCapability'
            });
          }
          if (this.logger && typeof this.logger.error === 'function') {
            this.logger.error(
              'Timed out writing stopped transition to DispatchWorkerCapability; ' +
              'leaving capability unknown and requiring operator review',
              { params: { workerId: this.workerId, drainTimeoutMs } }
            );
          }
          return {
            active: true,
            transitionedToStopped: false,
            status: 'unknown',
            requiresOperatorReview: true,
            reason: 'stopped_transition_timeout',
            workerId: this.workerId,
            relayDrained: true,
            queuesDrained: true,
            heartbeatDrained: true
          };
        }
        const stopRes = stopOutcome.stopRes;
        this.stopped = true;
        const currentHealth = cutoverGuard.getWorkerLifecycleHealth(this.scope);
        if (currentHealth && currentHealth.owner === this) {
          cutoverGuard.setWorkerLifecycleHealth(this.scope, {
            healthy: false,
            draining: false,
            stopped: true,
            requiresOperatorReview: false
          });
        }
        if (this.logger && typeof this.logger.info === 'function') {
          this.logger.info('DispatchWorkerCapability transitioned to stopped after full drain', {
            params: { workerId: this.workerId, reason }
          });
        }
        return {
          active: true,
          transitionedToStopped: true,
          status: 'stopped',
          requiresOperatorReview: false,
          workerId: this.workerId,
          stoppedAt: stopRes.stoppedAt,
          stopReason: stopRes.stopReason,
          relayDrained: true,
          queuesDrained: true,
          heartbeatDrained: true
        };
      } catch (err) {
        const errMsg = err && err.message ? err.message : String(err);
        const currentHealth = cutoverGuard.getWorkerLifecycleHealth(this.scope);
        if (currentHealth && currentHealth.owner === this) {
          cutoverGuard.setWorkerLifecycleHealth(this.scope, {
            healthy: false,
            draining: true,
            stopped: false,
            requiresOperatorReview: true,
            lastErrorCode: err && err.code ? err.code : 'WORKER_STOP_DB_ERROR',
            lastErrorMessage: errMsg
          });
        }
        if (this.logger && typeof this.logger.error === 'function') {
          this.logger.error(
            'Failed to write stopped transition to DispatchWorkerCapability; ' +
            'leaving capability unknown and requiring operator review',
            { params: { workerId: this.workerId, err: errMsg } }
          );
        }
        return {
          active: true,
          transitionedToStopped: false,
          status: 'unknown',
          requiresOperatorReview: true,
          reason: 'stopped_transition_db_error',
          workerId: this.workerId,
          error: errMsg,
          relayDrained: true,
          queuesDrained: true,
          heartbeatDrained: true
        };
      } finally {
        if (stopWriteTimer !== null) {
          clearTimeout(stopWriteTimer);
          stopWriteTimer = null;
        }
      }
    };

    this.stopPromise = runStop();
    return this.stopPromise;
  }
}

module.exports = {
  DEFAULT_HEARTBEAT_INTERVAL_MS,
  DEFAULT_HEARTBEAT_TIMEOUT_MS,
  DEFAULT_STOP_DRAIN_TIMEOUT_MS,
  WorkerCapabilityLifecycle
};
