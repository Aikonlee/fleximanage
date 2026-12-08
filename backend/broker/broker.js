// flexiWAN SD-WAN software - flexiEdge, flexiManage.
// For more information go to https://flexiwan.com
// Copyright (C) 2019  flexiWAN Ltd.

// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as
// published by the Free Software Foundation, either version 3 of the
// License, or (at your option) any later version.

// This program is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.

// You should have received a copy of the GNU Affero General Public License
// along with this program.  If not, see <https://www.gnu.org/licenses/>.

// Logic to start/stop a device
const configs = require('../configs')();
const deviceQueues = require('../utils/deviceQueue')(
  configs.get('kuePrefix'),
  configs.get('redisUrl')
);
const devUtils = require('./utils');
const async = require('async');
const logger = require('../logging/logging')({ module: module.filename, type: 'job' });
const dispatcher = require('../deviceLogic/dispatcher');
const { updateSyncStatus, updateSyncStatusBasedOnJobResult } =
  require('../deviceLogic/sync');
const connections = require('../websocket/Connections')();
const preDispatchFence = require('./preDispatchFence');
const cutoverGuard = require('./cutoverGuard');
const legacyReplayJournal = require('./legacyReplayJournal');

const DEFAULT_QUEUE_DRAIN_TIMEOUT_MS = 10000;
let brokerDraining = false;
const activeBrokerJobs = new Set();

/**
 * Returns true ONLY when transport preflight rejected before socket.send
 * (!isSocketAlive(info?.socket) && jobid !== '') on the first task (no prior task sent)
 * AND BEFORE the legacy replay journal has been armed.
 * Any error after journalArmed=true or any other error after sendAttempted=true (including
 * Send Timeout, non-OK device ACK, validation failure, or any task-2+ error) may have
 * crossed the journal/socket boundary and MUST quarantine rather than retry.
 */
const isProvenPreSocketFailure = (
  err,
  { sendAttempted, sentTaskCount, journalArmed = false }
) => {
  if (journalArmed === true || (err && err.journalArmed === true)) {
    return false;
  }
  if (
    err &&
    (
      err.journalDenied === true ||
      err.cutoverBlocked === true ||
      err.healthGateBlocked === true
    )
  ) {
    return false;
  }
  const errMsg = err && typeof err.message === 'string' ? err.message : '';
  return (
    (sendAttempted === true || (err && err.provenPreSocketBeforeJournal === true)) &&
    sentTaskCount === 0 &&
    errMsg === 'Socket Connection Error' &&
    !(err && err.type === 'timeout')
  );
};

exports.markAcceptingJobs = () => {
  brokerDraining = false;
};

exports.resetDrainState = () => {
  brokerDraining = false;
  activeBrokerJobs.clear();
};

exports.getInFlightJobCount = () => activeBrokerJobs.size;

/**
 * Drains in-flight broker jobs and shuts down device queues within drainTimeoutMs.
 * Never falsely reports drained=true when jobs or Kue shutdown time out.
 * @async
 * @param  {Object} [options]
 * @param  {number} [options.drainTimeoutMs=10000]
 * @return {Promise<Object>}
 */
exports.drainQueues = async ({ drainTimeoutMs = DEFAULT_QUEUE_DRAIN_TIMEOUT_MS } = {}) => {
  if (!Number.isFinite(drainTimeoutMs) || drainTimeoutMs < 0) {
    throw new Error('Invalid broker queue drainTimeoutMs');
  }
  brokerDraining = true;
  const hadInFlight = activeBrokerJobs.size > 0;
  const deadline = Date.now() + drainTimeoutMs;
  let timer = null;
  const timeoutToken = { __brokerQueueDrainTimedOut: true };

  const waitInFlightJobs = async () => {
    while (activeBrokerJobs.size > 0) {
      await Promise.allSettled(Array.from(activeBrokerJobs));
    }
  };

  const shutdownDeviceQueueAdapter = async () => {
    const remainingMs = Math.max(0, deadline - Date.now());
    if (deviceQueues && typeof deviceQueues.drainAndShutdown === 'function') {
      return deviceQueues.drainAndShutdown({ timeoutMs: remainingMs });
    }
    return { drained: true, timedOut: false, error: null };
  };

  const drainWork = (async () => {
    await waitInFlightJobs();
    const queueRes = await shutdownDeviceQueueAdapter();
    return { queueRes };
  })();

  try {
    const winner = await Promise.race([
      drainWork,
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(timeoutToken), drainTimeoutMs);
      })
    ]);
    if (winner === timeoutToken) {
      return {
        drained: false,
        timedOut: true,
        hadInFlight,
        inFlightJobs: activeBrokerJobs.size,
        queueShutdownError: null
      };
    }
    const queueRes = winner && winner.queueRes
      ? winner.queueRes
      : { drained: true, timedOut: false, error: null };
    const stillInFlight = activeBrokerJobs.size;
    const fullyDrained = stillInFlight === 0 &&
      queueRes.drained === true &&
      queueRes.timedOut !== true &&
      !queueRes.error;
    return {
      drained: fullyDrained,
      timedOut: Boolean(queueRes.timedOut),
      hadInFlight,
      inFlightJobs: stillInFlight,
      queueShutdownError: queueRes.error ? queueRes.error.message || String(queueRes.error) : null
    };
  } finally {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  }
};

/**
 * Validates broker startup compatibility with durable monotonic cutover state and, when
 * brokerLegacyReplayJournalEnabled is true, verifies the required MongoDB unique index
 * (autoIndex is false; fails closed when unverified).
 * Refuses fenced_only unless all non-stopped workers support the cutover guard.
 * When every broker feature flag is OFF, returns a fast all-off result without reading any
 * cutover/marker/worker store or verifying the journal index (flags-OFF deploy stays bootable).
 * @async
 * @param  {Object} [options] Optional store/config overrides
 * @return {Promise<Object>}  Compatibility check result
 */
const BROKER_FEATURE_FLAG_KEYS = Object.freeze([
  'brokerPreDispatchFenceEnabled',
  'brokerOutboxRelayEnabled',
  'brokerCutoverGuardEnabled',
  'brokerLegacyReplayJournalEnabled',
  'brokerLegacyReplayRecoveryEnabled'
]);

const isBrokerFeatureFlagEnabled = (effectiveConfigs, key) => {
  if (!effectiveConfigs || typeof effectiveConfigs.get !== 'function') return false;
  return effectiveConfigs.get(key, 'boolean') === true;
};

exports.validateStartupCompatibility = async (options = {}) => {
  const effectiveConfigs = options.configs || configs;
  // With every broker feature flag OFF the broker runs pure legacy dispatch. It must not
  // require a durable cutover baseline (or touch any cutover/marker/worker store or journal
  // index), otherwise a flags-OFF deploy is unbootable on an existing database.
  const anyBrokerFlagEnabled = BROKER_FEATURE_FLAG_KEYS.some((key) =>
    isBrokerFeatureFlagEnabled(effectiveConfigs, key)
  );
  if (!anyBrokerFlagEnabled) {
    return Object.freeze({
      skipped: true,
      guardEnabled: false,
      reason: 'all_broker_flags_off'
    });
  }
  const cutoverResult = await cutoverGuard.validateStartupCompatibility({
    configs: effectiveConfigs,
    ...options
  });
  if (legacyReplayJournal.isLegacyReplayJournalFlagEnabled(effectiveConfigs)) {
    const deploymentNamespace = legacyReplayJournal.resolveDeploymentNamespace(effectiveConfigs);
    legacyReplayJournal.resolveOwnerId(options.journalOwnerId);
    const indexResult = await legacyReplayJournal.verifyLegacyReplayJournalUniqueIndex({
      store: options.journalStore
    });
    return {
      ...cutoverResult,
      legacyReplayJournal: {
        enabled: true,
        deploymentNamespace,
        indexVerified: indexResult.verified,
        indexName: indexResult.indexName
      }
    };
  }
  return cutoverResult;
};

/**
 * A callback that is called when a device connects to the MGMT
 * @async
 * @param  {string} deviceId Device UUID
 * @return {void}
 */
exports.deviceConnectionOpened = async (deviceId) => {
  logger.debug('Broker: device connection opened', { params: { deviceID: deviceId } });
  try {
    if (brokerDraining) {
      throw new cutoverGuard.CutoverCompatibilityError(
        'Broker is draining for shutdown; refusing new device queue admission',
        { code: 'BROKER_DRAINING', status: 503 }
      );
    }
    // Always load durable cutover state and validate startup compatibility before
    // admitting any device queue, even when local guard flag is OFF.
    await exports.validateStartupCompatibility();
    cutoverGuard.assertWorkerHeartbeatHealthy({ configs });
    await deviceQueues.startQueue(deviceId, deviceProcessor);
  } catch (err) {
    logger.error('Broker starting queue error', { params: { err: err.message } });
    // the device should be reconnected if the queue was not started
    connections.deviceDisconnect(deviceId);
  }
};

/**
 * A callback that is called when a device disconnects from the MGMT
 * @async
 * @param  {string} deviceId Device UUID
 * @return {void}
 */
exports.deviceConnectionClosed = async (deviceId) => {
  logger.debug('Broker: device connection closed', { params: { deviceID: deviceId } });
  try {
    await deviceQueues.pauseQueue(deviceId);
  } catch (err) {
    logger.error('Broker pausing queue error', { params: { err: err.message } });
  }
};

/**
 * A job processor for a device queue message
 * @async
 * @param  {Object}  job job to be processed
 * @return {Promise}     a promise for processing the job
 */
const deviceProcessor = async (job) => {
  // Job is passed twice - for event data and event header.
  logger.info('Processing job', { params: { job: job }, job: job });

  if (brokerDraining) {
    throw new cutoverGuard.CutoverCompatibilityError(
      'Broker is draining for shutdown; refusing new job',
      { code: 'BROKER_DRAINING', status: 503 }
    );
  }

  // Fail closed before admitting any job if worker capability DB heartbeat is lost/stale
  // (when cutover guard lifecycle is active) or if durable cutover startup compatibility
  // has not been validated for this process.
  cutoverGuard.assertWorkerHeartbeatHealthy({ configs, operation: 'broker job admission' });
  await cutoverGuard.ensureStartupCompatibilityValidated({ configs });
  // Re-verify worker health after async startup compatibility DB read before starting dispatch.
  try {
    cutoverGuard.assertWorkerHeartbeatHealthy({ configs, operation: 'broker job dispatch' });
  } catch (healthErr) {
    healthErr.healthGateBlocked = true;
    healthErr.retrySafe = true;
    healthErr.ambiguous = false;
    healthErr.requiresSyncBarrier = false;
    healthErr.sentTaskCount = 0;
    throw healthErr;
  }

  const jobExecution = executeDeviceJob(job);
  activeBrokerJobs.add(jobExecution);
  try {
    return await jobExecution;
  } finally {
    activeBrokerJobs.delete(jobExecution);
  }
};

const executeDeviceJob = async (job) => {
  if (preDispatchFence.isFencedJob(job)) {
    return preDispatchFence.processFencedJob(job, {
      configs,
      devUtils,
      logger
    });
  }

  if (
    job &&
    job.data &&
    job.data.metadata &&
    (job.data.metadata.requiresSyncBarrier === true || job.data.metadata.ambiguous === true)
  ) {
    const replayErr = new Error(
      `Refusing to replay ambiguous job ${job.id} without sync barrier`
    );
    replayErr.ambiguous = true;
    replayErr.requiresSyncBarrier = true;
    replayErr.retrySafe = false;
    replayErr.replayBlocked = true;
    if (typeof job.attempts === 'function') job.attempts(1);
    if (typeof job.error === 'function') job.error(replayErr.message);
    if (typeof job.failed === 'function') job.failed();
    throw replayErr;
  }

  const isScopedLegacy = cutoverGuard.isScopedLegacyReprovisionJob(job);
  const journalEnabled =
    isScopedLegacy && legacyReplayJournal.isLegacyReplayJournalFlagEnabled(configs);
  let journalContext = null;

  if (journalEnabled) {
    // Stage 2 scoped legacy replay journal admission gate:
    // Runs regardless of cutover epoch once brokerLegacyReplayJournalEnabled is true.
    // Fails closed on missing/unverified unique index, read outage, or existing tombstone
    // BEFORE any socket sends, Redis sequence writes, or journal inserts.
    // Stage 2 intentionally omits Stage 3 recovery side effects and Kue secret scrubbing.
    let deploymentNamespace = null;
    let kueJobId = null;
    let ownerId = null;
    try {
      deploymentNamespace = legacyReplayJournal.resolveDeploymentNamespace(configs);
      kueJobId = legacyReplayJournal.normalizeKueJobId(job && job.id);
      ownerId = legacyReplayJournal.resolveOwnerId();
      await legacyReplayJournal.verifyLegacyReplayJournalUniqueIndex();
      const tombstoneResult = await legacyReplayJournal.readLegacyReplayTombstone({
        deploymentNamespace,
        kueJobId
      });
      if (tombstoneResult.exists === true) {
        const dupErr = new legacyReplayJournal.LegacyReplayJournalError(
          `Refusing to replay legacy job ${kueJobId}: durable replay tombstone exists`,
          {
            code: 'LEGACY_REPLAY_TOMBSTONE_EXISTS',
            status: 409,
            outcome: legacyReplayJournal.JOURNAL_OUTCOMES.DENIED_DUPLICATE
          }
        );
        dupErr.journalDenied = true;
        dupErr.journalOutcome = legacyReplayJournal.JOURNAL_OUTCOMES.DENIED_DUPLICATE;
        dupErr.replayBlocked = true;
        dupErr.ambiguous = true;
        dupErr.requiresSyncBarrier = true;
        dupErr.retrySafe = false;
        dupErr.sendAttempted = false;
        dupErr.sentTaskCount = 0;
        dupErr.phase = 'admission';
        logger.warn('Legacy replay journal blocked duplicate job at admission', {
          params: {
            jobId: kueJobId,
            deploymentNamespace,
            ownerId,
            code: dupErr.code,
            outcome: dupErr.journalOutcome,
            phase: 'admission'
          }
        });
        if (job && job.data && job.data.metadata && typeof job.data.metadata === 'object') {
          job.data.metadata.ambiguous = true;
          job.data.metadata.requiresSyncBarrier = true;
        }
        if (typeof job.attempts === 'function') job.attempts(1);
        if (typeof job.error === 'function') job.error(dupErr.message);
        if (typeof job.failed === 'function') job.failed();
        throw dupErr;
      }
      journalContext = Object.freeze({
        deploymentNamespace,
        kueJobId,
        ownerId
      });
    } catch (journalErr) {
      if (journalErr && journalErr.journalDenied === true) {
        throw journalErr;
      }
      const failClosedErr = journalErr instanceof legacyReplayJournal.LegacyReplayJournalError
        ? journalErr
        : new legacyReplayJournal.LegacyReplayJournalError(
          'Legacy replay journal admission check failed; failing closed',
          {
            code: (journalErr && journalErr.code) || 'JOURNAL_ADMISSION_FAILED',
            status: 503,
            outcome: legacyReplayJournal.JOURNAL_OUTCOMES.DENIED_UNKNOWN
          }
        );
      failClosedErr.journalDenied = true;
      failClosedErr.journalOutcome =
        failClosedErr.outcome || legacyReplayJournal.JOURNAL_OUTCOMES.DENIED_UNKNOWN;
      failClosedErr.retrySafe = false;
      failClosedErr.ambiguous = false;
      failClosedErr.requiresSyncBarrier = false;
      failClosedErr.sendAttempted = false;
      failClosedErr.sentTaskCount = 0;
      failClosedErr.phase = 'admission';
      logger.error('Legacy replay journal admission failed closed before sends', {
        params: {
          jobId: kueJobId || 'invalid',
          deploymentNamespace: deploymentNamespace || 'unverified',
          ownerId: ownerId || 'unknown',
          code: failClosedErr.code,
          causeCode: failClosedErr.causeCode || null,
          phase: 'admission'
        }
      });
      throw failClosedErr;
    }
  }

  let preDispatchEpoch = null;
  if (isScopedLegacy) {
    try {
      const admission = await cutoverGuard.assertLegacyConsumerAdmission({
        configs,
        job,
        phase: 'pre_dispatch',
        taskIndex: 0,
        sentTaskCount: 0
      });
      preDispatchEpoch = admission.epoch;
    } catch (cutoverErr) {
      logger.error('Cutover guard blocked legacy tunnel reprovision job before first socket send', {
        params: {
          jobId: job && job.id,
          code: cutoverErr.code || 'CUTOVER_LEGACY_CONSUMER_BLOCKED',
          err: cutoverErr.message
        },
        job
      });
      try {
        const resp = job && job.data && job.data.response ? job.data.response : {};
        await dispatcher.error(job.id, {
          ...resp,
          data: {
            ...(resp.data && typeof resp.data === 'object' ? resp.data : {}),
            error: cutoverErr.message
          }
        });
      } catch (cbErr) {
        logger.error('Dispatcher error callback failed after cutover rejection', {
          params: { jobId: job && job.id, err: cbErr.message }
        });
      }
      throw cutoverErr;
    }
  }

  // Get tasks
  const tasks = job.data.message.tasks;
  const tasksLength = tasks.length;
  let curTask = 0;
  let sentTaskCount = 0;
  let sendAttempted = false;
  let journalArmed = false;
  let localPermit = null;
  let lastAckedTaskIndex = 0;
  const dispatchedTaskIndexes = new Set();
  // Build operations from tasks
  const operations = [];
  const mId = job.data.metadata.target;
  const org = job.data.metadata.org;

  // Centralized fail-closed worker lifecycle health check run synchronously immediately
  // before every socket send (all legacy tasks, scoped and non-scoped).
  // Note: residual read-to-socket TOCTOU after this check passes remains a device-side gate.
  const assertPreSendWorkerHealth = (taskIndex) => {
    try {
      cutoverGuard.assertWorkerHeartbeatHealthy({
        configs,
        operation: `broker socket send (task ${taskIndex}/${tasksLength})`
      });
      return null;
    } catch (healthErr) {
      healthErr.healthGateBlocked = true;
      healthErr.sendAttempted = sendAttempted;
      healthErr.sentTaskCount = sentTaskCount;
      healthErr.totalTaskCount = tasksLength;
      healthErr.taskIndex = taskIndex;
      if (journalArmed) {
        healthErr.journalArmed = true;
      }
      if (sentTaskCount > 0 || sendAttempted || journalArmed) {
        healthErr.ambiguous = true;
        healthErr.requiresSyncBarrier = true;
        healthErr.retrySafe = false;
        healthErr.message =
          `${healthErr.message} (ambiguous partial dispatch after ` +
          `${sentTaskCount}/${tasksLength} tasks; sync barrier required)`;
      } else {
        healthErr.ambiguous = false;
        healthErr.requiresSyncBarrier = false;
        healthErr.retrySafe = true;
      }
      return healthErr;
    }
  };

  const buildJournalBeforeSocketSend = (taskIndex) => async () => {
    const healthErrBefore = assertPreSendWorkerHealth(taskIndex);
    if (healthErrBefore) {
      throw healthErrBefore;
    }

    if (taskIndex === 1) {
      if (journalArmed || localPermit !== null || dispatchedTaskIndexes.has(1)) {
        const dupLocalErr = new legacyReplayJournal.LegacyReplayJournalError(
          'Refusing duplicate Task 1 dispatch within the same broker job execution',
          {
            code: 'LEGACY_REPLAY_PERMIT_ALREADY_ARMED',
            status: 409,
            outcome: legacyReplayJournal.JOURNAL_OUTCOMES.DENIED_DUPLICATE
          }
        );
        dupLocalErr.journalDenied = true;
        dupLocalErr.journalOutcome = legacyReplayJournal.JOURNAL_OUTCOMES.DENIED_DUPLICATE;
        dupLocalErr.journalArmed = true;
        dupLocalErr.replayBlocked = true;
        dupLocalErr.ambiguous = true;
        dupLocalErr.requiresSyncBarrier = true;
        dupLocalErr.retrySafe = false;
        dupLocalErr.sendAttempted = sendAttempted;
        dupLocalErr.sentTaskCount = sentTaskCount;
        dupLocalErr.totalTaskCount = tasksLength;
        dupLocalErr.taskIndex = 1;
        throw dupLocalErr;
      }

      // Re-verify cutover state immediately before insert-once journal acquisition
      try {
        await cutoverGuard.assertLegacyConsumerAdmission({
          configs,
          job,
          phase: 'pre_first_task_journal',
          taskIndex: 1,
          sentTaskCount: 0,
          expectedEpoch: preDispatchEpoch
        });
      } catch (cutoverErr) {
        cutoverErr.cutoverBlocked = true;
        cutoverErr.sendAttempted = false;
        cutoverErr.sentTaskCount = 0;
        cutoverErr.totalTaskCount = tasksLength;
        cutoverErr.taskIndex = 1;
        cutoverErr.ambiguous = false;
        cutoverErr.requiresSyncBarrier = false;
        cutoverErr.retrySafe = false;
        throw cutoverErr;
      }

      const healthErrAfterCutover = assertPreSendWorkerHealth(1);
      if (healthErrAfterCutover) {
        throw healthErrAfterCutover;
      }

      // Re-prove socket is still live BEFORE unique index check and journal arming
      const preIndexInfo = connections.getDeviceInfo(mId);
      if (
        preIndexInfo &&
        preIndexInfo.org !== undefined &&
        org != null &&
        preIndexInfo.org !== org
      ) {
        throw new Error('Send General Error');
      }
      if (!preIndexInfo || !connections.isSocketAlive(preIndexInfo.socket)) {
        const preSocketErr = new Error('Socket Connection Error');
        preSocketErr.provenPreSocketBeforeJournal = true;
        throw preSocketErr;
      }

      // Fail closed if unique index was dropped or is unverified before insert
      try {
        await legacyReplayJournal.verifyLegacyReplayJournalUniqueIndex();
      } catch (idxErr) {
        const unverifiedErr = idxErr instanceof legacyReplayJournal.LegacyReplayJournalError
          ? idxErr
          : new legacyReplayJournal.LegacyReplayJournalError(
            'Legacy replay journal unique index verification failed before insert; failing closed',
            {
              code: (idxErr && idxErr.code) || 'JOURNAL_UNIQUE_INDEX_UNVERIFIED',
              status: 503,
              outcome: legacyReplayJournal.JOURNAL_OUTCOMES.DENIED_UNKNOWN
            }
          );
        unverifiedErr.journalDenied = true;
        unverifiedErr.journalOutcome =
          unverifiedErr.outcome || legacyReplayJournal.JOURNAL_OUTCOMES.DENIED_UNKNOWN;
        unverifiedErr.journalArmed = false;
        unverifiedErr.ambiguous = false;
        unverifiedErr.requiresSyncBarrier = false;
        unverifiedErr.retrySafe = false;
        unverifiedErr.sendAttempted = false;
        unverifiedErr.sentTaskCount = 0;
        unverifiedErr.totalTaskCount = tasksLength;
        unverifiedErr.taskIndex = 1;
        logger.error('Legacy replay journal index verification failed before Task 1 insert', {
          params: {
            jobId: journalContext.kueJobId,
            deploymentNamespace: journalContext.deploymentNamespace,
            ownerId: journalContext.ownerId,
            code: unverifiedErr.code,
            causeCode: unverifiedErr.causeCode || null,
            phase: 'first_task_pre_insert'
          }
        });
        throw unverifiedErr;
      }

      // Re-prove socket is still live immediately before arming journal insert
      const preArmInfo = connections.getDeviceInfo(mId);
      if (!preArmInfo || !connections.isSocketAlive(preArmInfo.socket)) {
        const preSocketErr = new Error('Socket Connection Error');
        preSocketErr.provenPreSocketBeforeJournal = true;
        throw preSocketErr;
      }

      // Point of no return: arm journal right before majority+j insert-once write.
      // Any failure after this line (including unknown insert outcome or post-insert
      // disconnect) MUST quarantine and NEVER retry.
      journalArmed = true;

      const recoveryEnabled = journalEnabled &&
        configs.get('brokerLegacyReplayRecoveryEnabled', 'boolean') === true;
      let acquireDecision;
      if (recoveryEnabled) {
        try {
          const { buildLegacyReplayRecoveryIdentity } =
            require('./legacyReplayRecovery');
          const { prepareLegacyReplayRecoveryPermit } =
            require('./legacyReplayRecoveryPermit');
          const identity = buildLegacyReplayRecoveryIdentity({
            job,
            deploymentNamespace: journalContext.deploymentNamespace,
            ownerExecutionToken: journalContext.ownerId
          });
          acquireDecision = await prepareLegacyReplayRecoveryPermit({ identity });
        } catch (recoveryErr) {
          acquireDecision = {
            granted: false,
            outcome: legacyReplayJournal.JOURNAL_OUTCOMES.DENIED_UNKNOWN,
            errorCode: recoveryErr && recoveryErr.code
              ? recoveryErr.code
              : 'LEGACY_REPLAY_RECOVERY_ERROR'
          };
        }
      } else {
        acquireDecision = await legacyReplayJournal.acquireLegacyReplayPermit({
          deploymentNamespace: journalContext.deploymentNamespace,
          kueJobId: journalContext.kueJobId,
          ownerId: journalContext.ownerId
        });
      }

      if (
        !acquireDecision ||
        acquireDecision.granted !== true ||
        !legacyReplayJournal.isAuthenticLocalPermit(acquireDecision.permit, {
          deploymentNamespace: journalContext.deploymentNamespace,
          kueJobId: journalContext.kueJobId,
          ownerId: journalContext.ownerId
        })
      ) {
        const outcome = acquireDecision && acquireDecision.outcome
          ? acquireDecision.outcome
          : legacyReplayJournal.JOURNAL_OUTCOMES.DENIED_UNKNOWN;
        const isDup = outcome === legacyReplayJournal.JOURNAL_OUTCOMES.DENIED_DUPLICATE;
        const denyErr = new legacyReplayJournal.LegacyReplayJournalError(
          isDup
            ? `Legacy replay journal denied duplicate claim for job ${journalContext.kueJobId}`
            : 'Legacy replay journal denied unknown claim outcome for job ' +
              `${journalContext.kueJobId}`,
          {
            code: isDup
              ? 'LEGACY_REPLAY_DUPLICATE_CLAIM'
              : 'LEGACY_REPLAY_UNKNOWN_CLAIM',
            status: isDup ? 409 : 503,
            outcome,
            causeCode: acquireDecision && acquireDecision.errorCode
              ? acquireDecision.errorCode
              : null
          }
        );
        denyErr.journalDenied = true;
        denyErr.journalOutcome = outcome;
        denyErr.journalArmed = true;
        denyErr.replayBlocked = isDup;
        denyErr.ambiguous = true;
        denyErr.requiresSyncBarrier = true;
        denyErr.retrySafe = false;
        denyErr.sendAttempted = false;
        denyErr.sentTaskCount = 0;
        denyErr.totalTaskCount = tasksLength;
        denyErr.taskIndex = 1;
        logger.warn('Legacy replay journal denied first-task send permit', {
          params: {
            jobId: journalContext.kueJobId,
            deploymentNamespace: journalContext.deploymentNamespace,
            ownerId: journalContext.ownerId,
            code: denyErr.code,
            outcome,
            causeCode: denyErr.causeCode || null,
            phase: 'first_task_acquire'
          }
        });
        throw denyErr;
      }

      const healthErrAfterInsert = assertPreSendWorkerHealth(1);
      if (healthErrAfterInsert) {
        healthErrAfterInsert.journalArmed = true;
        throw healthErrAfterInsert;
      }

      localPermit = acquireDecision.permit;
      dispatchedTaskIndexes.add(1);
      sendAttempted = true;
      return { allowed: true, permit: localPermit };
    }

    // Tasks 2+: allowed ONLY for the original authentic in-memory permit after prior ACK;
    // NEVER re-acquires journal and NEVER replays an earlier task index.
    if (
      !journalArmed ||
      sentTaskCount !== taskIndex - 1 ||
      lastAckedTaskIndex !== taskIndex - 1 ||
      dispatchedTaskIndexes.has(taskIndex) ||
      !legacyReplayJournal.isAuthenticLocalPermit(localPermit, {
        deploymentNamespace: journalContext.deploymentNamespace,
        kueJobId: journalContext.kueJobId,
        ownerId: journalContext.ownerId
      })
    ) {
      const contErr = new legacyReplayJournal.LegacyReplayJournalError(
        `Refusing task ${taskIndex}/${tasksLength} without authentic local permit and prior ACK`,
        {
          code: 'LEGACY_REPLAY_CONTINUATION_DENIED',
          status: 409,
          outcome: legacyReplayJournal.JOURNAL_OUTCOMES.DENIED_DUPLICATE
        }
      );
      contErr.journalDenied = true;
      contErr.journalOutcome = legacyReplayJournal.JOURNAL_OUTCOMES.DENIED_DUPLICATE;
      contErr.journalArmed = true;
      contErr.replayBlocked = true;
      contErr.ambiguous = true;
      contErr.requiresSyncBarrier = true;
      contErr.retrySafe = false;
      contErr.sendAttempted = sendAttempted;
      contErr.sentTaskCount = sentTaskCount;
      contErr.totalTaskCount = tasksLength;
      contErr.taskIndex = taskIndex;
      throw contErr;
    }

    dispatchedTaskIndexes.add(taskIndex);
    sendAttempted = true;
    return { allowed: true, permit: localPermit };
  };

  const dispatchTask = (task, taskIndex, inp, done) => {
    const handleSendError = (err) => {
      const sendErr = err instanceof Error ? err : new Error(String(err));
      if (
        sendErr.journalDenied === true ||
        sendErr.cutoverBlocked === true ||
        sendErr.healthGateBlocked === true
      ) {
        if (journalArmed) {
          sendErr.journalArmed = true;
        }
        return done(sendErr, false);
      }
      sendErr.sendAttempted = sendAttempted || !journalEnabled;
      sendErr.sentTaskCount = sentTaskCount;
      sendErr.totalTaskCount = tasksLength;
      sendErr.taskIndex = taskIndex;
      if (journalArmed) {
        sendErr.journalArmed = true;
      }
      if (isProvenPreSocketFailure(sendErr, {
        sendAttempted: sendErr.sendAttempted,
        sentTaskCount,
        journalArmed
      })) {
        sendErr.ambiguous = false;
        sendErr.requiresSyncBarrier = false;
        sendErr.retrySafe = true;
      } else {
        sendErr.ambiguous = true;
        sendErr.requiresSyncBarrier = true;
        sendErr.retrySafe = false;
      }
      return done(sendErr, false);
    };

    if (!journalEnabled) {
      sendAttempted = true;
      try {
        const step = devUtils.sendMsg(org, mId, task, job, taskIndex, tasksLength);
        step(inp, (err, res) => {
          if (!err) {
            sentTaskCount += 1;
            lastAckedTaskIndex = taskIndex;
            return done(null, res);
          }
          return handleSendError(err);
        });
      } catch (syncErr) {
        return handleSendError(syncErr);
      }
      return;
    }

    const beforeSocketSend = buildJournalBeforeSocketSend(taskIndex);
    const supportsNativeBeforeSocketSend = Boolean(
      connections &&
      connections.deviceSendMessage &&
      connections.deviceSendMessage.supportsBeforeSocketSend === true
    );

    if (supportsNativeBeforeSocketSend) {
      try {
        const step = devUtils.sendMsg(org, mId, task, job, taskIndex, tasksLength, {
          beforeSocketSend,
          requireDirectSocket: true
        });
        step(inp, (err, res) => {
          if (!err) {
            sentTaskCount += 1;
            lastAckedTaskIndex = taskIndex;
            return done(null, res);
          }
          return handleSendError(err);
        });
      } catch (syncErr) {
        return handleSendError(syncErr);
      }
      return;
    }

    // Fallback when connections.deviceSendMessage is a test stub without native beforeSocketSend:
    // enforce transport preflight -> journal arming -> post-arm live socket check before send.
    Promise.resolve()
      .then(async () => {
        const preflightInfo = connections.getDeviceInfo(mId);
        if (
          preflightInfo &&
          preflightInfo.org !== undefined &&
          org != null &&
          preflightInfo.org !== org
        ) {
          throw new Error('Send General Error');
        }
        if (!preflightInfo || !connections.isSocketAlive(preflightInfo.socket)) {
          const preSocketErr = new Error('Socket Connection Error');
          preSocketErr.provenPreSocketBeforeJournal = true;
          throw preSocketErr;
        }
        const gateDecision = await beforeSocketSend();
        if (!gateDecision || gateDecision.allowed !== true) {
          const denyErr = new Error('Pre-socket send gate denied dispatch without explicit allow');
          denyErr.journalDenied = true;
          denyErr.journalArmed = journalArmed;
          denyErr.ambiguous = true;
          denyErr.requiresSyncBarrier = true;
          denyErr.retrySafe = false;
          throw denyErr;
        }
        const postArmInfo = connections.getDeviceInfo(mId);
        if (!postArmInfo || !connections.isSocketAlive(postArmInfo.socket)) {
          throw new Error('Socket Connection Error');
        }
      })
      .then(() => {
        const step = devUtils.sendMsg(org, mId, task, job, taskIndex, tasksLength);
        step(inp, (err, res) => {
          if (!err) {
            sentTaskCount += 1;
            lastAckedTaskIndex = taskIndex;
            return done(null, res);
          }
          return handleSendError(err);
        });
      })
      .catch((gateErr) => handleSendError(gateErr));
  };

  return new Promise((resolve, reject) => {
    operations.push((callback) => { callback(null, 'Start Job Tasks, job ID=' + job.id); });
    tasks.forEach((task) => {
      const taskIndex = ++curTask;
      if (isScopedLegacy) {
        operations.push((inp, done) => {
          const preAdmissionHealthErr = assertPreSendWorkerHealth(taskIndex);
          if (preAdmissionHealthErr) {
            return done(preAdmissionHealthErr, false);
          }
          cutoverGuard.assertLegacyConsumerAdmission({
            configs,
            job,
            phase: taskIndex === 1 ? 'pre_first_task' : 'between_tasks',
            taskIndex,
            sentTaskCount,
            expectedEpoch: preDispatchEpoch
          })
            .then(() => {
              const preSendHealthErr = assertPreSendWorkerHealth(taskIndex);
              if (preSendHealthErr) {
                return done(preSendHealthErr, false);
              }
              dispatchTask(task, taskIndex, inp, done);
            })
            .catch((cutoverErr) => {
              cutoverErr.cutoverBlocked = true;
              cutoverErr.sendAttempted = sendAttempted;
              cutoverErr.sentTaskCount = sentTaskCount;
              cutoverErr.totalTaskCount = tasksLength;
              cutoverErr.taskIndex = taskIndex;
              if (journalArmed) {
                cutoverErr.journalArmed = true;
              }
              if (sentTaskCount > 0 || sendAttempted || journalArmed) {
                cutoverErr.ambiguous = true;
                cutoverErr.requiresSyncBarrier = true;
                cutoverErr.retrySafe = false;
                if (!/ambiguous|sync barrier/i.test(cutoverErr.message || '')) {
                  cutoverErr.message =
                    `${cutoverErr.message} (ambiguous partial dispatch after ` +
                    `${sentTaskCount}/${tasksLength} tasks; sync barrier required)`;
                }
              } else {
                cutoverErr.ambiguous = false;
                cutoverErr.requiresSyncBarrier = false;
                cutoverErr.retrySafe = false;
              }
              done(cutoverErr, false);
            });
        });
      } else {
        operations.push((inp, done) => {
          const preSendHealthErr = assertPreSendWorkerHealth(taskIndex);
          if (preSendHealthErr) {
            return done(preSendHealthErr, false);
          }
          dispatchTask(task, taskIndex, inp, done);
        });
      }
    });
    // Execute all tasks
    // 1. Loop on all job transaction messages
    // 2. Send to device over a web socket
    // 3. Update transaction job progress
    async.waterfall(operations, async (error, results) => {
      if (error) {
        if (error.journalDenied === true) {
          if (
            error.ambiguous === true ||
            error.replayBlocked === true ||
            error.journalArmed === true ||
            journalArmed === true
          ) {
            error.ambiguous = true;
            error.requiresSyncBarrier = true;
            error.retrySafe = false;
            if (journalArmed) {
              error.journalArmed = true;
            }
            if (job && job.data && job.data.metadata && typeof job.data.metadata === 'object') {
              job.data.metadata.ambiguous = true;
              job.data.metadata.requiresSyncBarrier = true;
            }
            if (typeof job.attempts === 'function') job.attempts(1);
            if (typeof job.error === 'function') job.error(error.message);
            if (typeof job.failed === 'function') job.failed();
          }
          // Stage 2: no Stage 3 recovery side effects / dispatcher.error / scrub on journal denial,
          // and never clobber an active concurrent winning worker. Never call job.save().
          return reject(error);
        }

        logger.error('Job error', { params: { job: job, err: error.message }, job: job });
        const resolvedJournalArmed = Boolean(journalArmed || error.journalArmed);
        if (
          error.healthGateBlocked === true &&
          error.sentTaskCount === 0 &&
          error.sendAttempted !== true &&
          !resolvedJournalArmed
        ) {
          // Pre-send non-delivery before any task crossed the socket boundary:
          // keep retry-safe without marking device out-of-sync or failing the job permanently.
          return reject(error);
        }
        // Call error callback only if the job reached maximal retries
        // We check if the remaining attempts are less than 1 instead of 0
        // since this code runs before the number of attempts is decreased.
        const { remaining } = job.toJSON().attempts;
        const sendAttempts = job.data.metadata.sendAttempts ?? 0;
        const resolvedSentCount = typeof error.sentTaskCount === 'number'
          ? error.sentTaskCount
          : sentTaskCount;
        const resolvedSendAttempted = Boolean(
          error.sendAttempted || sendAttempted || resolvedSentCount > 0
        );
        const provenPreSocket = isProvenPreSocketFailure(error, {
          sendAttempted: resolvedSendAttempted,
          sentTaskCount: resolvedSentCount,
          journalArmed: resolvedJournalArmed
        });
        const isAmbiguous =
          resolvedJournalArmed ||
          error.ambiguous === true ||
          error.requiresSyncBarrier === true ||
          (error.healthGateBlocked === true && resolvedSentCount > 0) ||
          (error.cutoverBlocked === true && resolvedSentCount > 0) ||
          (resolvedSendAttempted && !provenPreSocket);

        if (isAmbiguous) {
          const resolvedTotalCount = typeof error.totalTaskCount === 'number'
            ? error.totalTaskCount
            : tasksLength;
          const resolvedTaskIndex = typeof error.taskIndex === 'number'
            ? error.taskIndex
            : Math.min(resolvedSentCount + 1, resolvedTotalCount || 1);
          error.ambiguous = true;
          error.requiresSyncBarrier = true;
          error.retrySafe = false;
          error.sendAttempted = resolvedSendAttempted;
          error.sentTaskCount = resolvedSentCount;
          error.totalTaskCount = resolvedTotalCount;
          if (resolvedJournalArmed) {
            error.journalArmed = true;
          }
          const ambiguityDetail = resolvedSentCount > 0
            ? `ambiguous partial dispatch after ${resolvedSentCount}/${resolvedTotalCount} tasks`
            : `post-send or unknown ACK outcome on task ${resolvedTaskIndex}/${resolvedTotalCount}`;
          const callbackErrorMessage = /ambiguous|sync barrier/i.test(error.message || '')
            ? error.message
            : `${error.message} (${ambiguityDetail}; sync barrier required)`;
          try {
            const resp = job && job.data && job.data.response ? job.data.response : {};
            await dispatcher.error(job.id, {
              ...resp,
              data: {
                ...(resp.data && typeof resp.data === 'object' ? resp.data : {}),
                error: callbackErrorMessage,
                ambiguous: true,
                requiresSyncBarrier: true,
                sendAttempted: resolvedSendAttempted,
                sentTaskCount: resolvedSentCount,
                totalTaskCount: resolvedTotalCount
              }
            });
          } catch (cbErr) {
            logger.error('Dispatcher error callback failed after ambiguous dispatch failure', {
              params: { jobId: job.id, err: cbErr.message }
            });
          }
          if (job && job.data && job.data.metadata && typeof job.data.metadata === 'object') {
            job.data.metadata.ambiguous = true;
            job.data.metadata.requiresSyncBarrier = true;
          }
          if (typeof job.attempts === 'function') job.attempts(1);
          if (typeof job.error === 'function') job.error(error.message);
          if (typeof job.failed === 'function') job.failed();
        } else if (error.cutoverBlocked === true) {
          try {
            const resp = job && job.data && job.data.response ? job.data.response : {};
            await dispatcher.error(job.id, {
              ...resp,
              data: {
                ...(resp.data && typeof resp.data === 'object' ? resp.data : {}),
                error: error.message
              }
            });
          } catch (cbErr) {
            logger.error('Dispatcher error callback failed after pre-send cutover rejection', {
              params: { jobId: job.id, err: cbErr.message }
            });
          }
          if (typeof job.attempts === 'function') job.attempts(1);
          if (typeof job.error === 'function') job.error(error.message);
          if (typeof job.failed === 'function') job.failed();
        } else if (provenPreSocket && journalEnabled) {
          // Persist bounded secret-safe pre-send retry counter via atomic narrow Redis hash
          // update keyed by stable Kue job identity (NEVER calls job.save() or rewrites job.data).
          // Fails closed on any counter read/write/corruption/unavailability error.
          let counterResult;
          try {
            counterResult = await legacyReplayJournal.consumePreSendRetryAttempt({
              configs,
              job,
              kueJobId: journalContext.kueJobId,
              deploymentNamespace: journalContext.deploymentNamespace,
              fallbackClients: [
                deviceQueues && deviceQueues.queue && deviceQueues.queue.client,
                connections && connections.redisClient
              ],
              legacyInMemoryAttempts:
                job && job.data && job.data.metadata
                  ? job.data.metadata.sendAttempts
                  : undefined
            });
          } catch (counterErr) {
            const failClosedErr = counterErr instanceof legacyReplayJournal.LegacyReplayJournalError
              ? counterErr
              : new legacyReplayJournal.LegacyReplayJournalError(
                'Failed to persist bounded pre-send retry counter; failing closed',
                {
                  code: (counterErr && counterErr.code) || 'PRE_SEND_RETRY_COUNTER_FAILED',
                  status: 503,
                  outcome: legacyReplayJournal.JOURNAL_OUTCOMES.DENIED_UNKNOWN
                }
              );
            failClosedErr.preSendCounterError = true;
            failClosedErr.retrySafe = false;
            failClosedErr.ambiguous = false;
            failClosedErr.requiresSyncBarrier = false;
            failClosedErr.journalArmed = false;
            failClosedErr.sendAttempted = false;
            failClosedErr.sentTaskCount = 0;
            logger.error('Pre-send retry counter read/write failed; failing closed without retry', {
              params: {
                jobId: journalContext.kueJobId,
                deploymentNamespace: journalContext.deploymentNamespace,
                code: failClosedErr.code,
                causeCode: failClosedErr.causeCode || null
              }
            });
            if (typeof job.attempts === 'function') job.attempts(1);
            if (typeof job.error === 'function') job.error(failClosedErr.message);
            if (typeof job.failed === 'function') job.failed();
            return reject(failClosedErr);
          }

          if (counterResult.allowed === true) {
            // Update in-memory mirror only; NEVER call job.save() to avoid rewriting secrets.
            if (job && job.data && job.data.metadata && typeof job.data.metadata === 'object') {
              job.data.metadata.sendAttempts = counterResult.attempts;
            }
            job.state('inactive');
            logger.info('The device message is not sent, the job state set as pending', {
              params: {
                jobId: journalContext.kueJobId,
                sendAttempts: counterResult.previousAttempts,
                nextSendAttempts: counterResult.attempts,
                maxSendAttempts: counterResult.maxAttempts
              },
              job
            });
            return resolve(false);
          }

          // Max bounded pre-send retries exhausted across reloads/workers:
          // fail without re-queueing to inactive and without calling job.save().
          if (job && job.data && job.data.metadata && typeof job.data.metadata === 'object') {
            job.data.metadata.sendAttempts = counterResult.attempts;
          }
          error.preSendRetryExhausted = true;
          error.preSendAttempts = counterResult.attempts;
          error.maxPreSendAttempts = counterResult.maxAttempts;
          error.retrySafe = false;
          if (typeof job.attempts === 'function') job.attempts(1);
          if (typeof job.error === 'function') job.error(error.message);
          if (typeof job.failed === 'function') job.failed();
          if (remaining <= 1) {
            try {
              await dispatcher.error(job.id, job.data.response);
            } catch (cbErr) {
              logger.error('Dispatcher error callback failed', {
                params: { jobId: job.id, err: cbErr.message }
              });
            }
          }
        } else if (provenPreSocket && sendAttempts < 3) {
          // the device message is not sent, set the job state as pending
          // it will be processed on the next connection
          job.data.metadata.sendAttempts = sendAttempts + 1;
          job.state('inactive');
          job.save();
          logger.info('The device message is not sent, the job state set as pending',
            { params: { sendAttempts }, job: job });
          return resolve(false);
        } else if (remaining <= 1) {
          try {
            await dispatcher.error(job.id, job.data.response);
          } catch (cbErr) {
            logger.error('Dispatcher error callback failed', {
              params: { jobId: job.id, err: cbErr.message }
            });
          }
        }
        if (!isAmbiguous && error.message === 'Send Timeout') {
          // If the device paused, reject doesn't mark the job as failed
          // In that case we make sure to explicitly mark it this way
          // If reject executed correctly, it overrides this failure
          if (typeof job.error === 'function') job.error(error.message);
          if (typeof job.failed === 'function') job.failed();
        }
        try {
          const { socket, deviceObj } = connections.getDeviceInfo(mId) ?? {};
          if (deviceObj && connections.isSocketAlive(socket)) {
            // This call takes care of setting the legacy device sync status to not-synced.
            await updateSyncStatusBasedOnJobResult(org, deviceObj, mId, false);
          } else {
            logger.warn('Failed to update sync status, device not connected', {
              params: { machineId: mId }
            });
          }
        } catch (err) {
          logger.warn('Failed to update sync status', {
            params: { err: err.message, machineId: mId }
          });
        }
        reject(
          error.cutoverBlocked === true ||
          error.healthGateBlocked === true ||
          error.journalDenied === true ||
          error.journalArmed === true ||
          error.ambiguous === true ||
          error.sendAttempted === true ||
          error.preSendRetryExhausted === true ||
          error.preSendCounterError === true
            ? error
            : error.message
        );
      } else {
        logger.info('Job completed', {
          params: {
            results: results.message,
            deviceHash: results['router-cfg-hash'] || 'n/a'
          },
          job: job
        });
        // Dispatch the response for Job completion
        // In the past this was called from job complete event but there were some missing events
        // So moved the dispatcher to here
        const response = {
          ...job.data.response,
          data: { ...job.data.response.data, agentMessage: results.message }
        };
        try {
          await dispatcher.complete(job.id, response);
        } catch (cbErr) {
          logger.error('Dispatcher complete callback failed', {
            params: { jobId: job.id, err: cbErr.message }
          });
        }
        // Device configuration hash is included in every job
        // response. Use it to update the device's sync status
        try {
          const deviceInfo = connections.getDeviceInfo(mId);
          if (deviceInfo) {
            await updateSyncStatus(org, deviceInfo.deviceObj, mId, results['router-cfg-hash']);
          } else {
            logger.warn('Device sync status update failed, no device info returned', {
              params: { machineId: mId }
            });
          }
        } catch (err) {
          logger.error('Device sync status update failed', {
            params: { err: err.message, machineId: mId }
          });
          return reject(err.message);
        }
        // Clear unsuccessful attempts errors
        job.error('');
        resolve(true);
      }
    });
  });
};
