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

const DEFAULT_QUEUE_DRAIN_TIMEOUT_MS = 10000;
let brokerDraining = false;
const activeBrokerJobs = new Set();

/**
 * Returns true ONLY when Connections.js:1611-1616 rejected before socket.send
 * (!isSocketAlive(info?.socket) && jobid !== '') on the first task (no prior task sent).
 * Any other error after sendAttempted=true (including Send Timeout, non-OK device ACK,
 * validation failure, or any task-2+ error) may have crossed the socket boundary.
 */
const isProvenPreSocketFailure = (err, { sendAttempted, sentTaskCount }) => {
  const errMsg = err && typeof err.message === 'string' ? err.message : '';
  return (
    sendAttempted === true &&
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
 * Validates broker startup compatibility with durable monotonic cutover state.
 * Refuses fenced_only unless all non-stopped workers support the cutover guard.
 * @async
 * @param  {Object} [options] Optional store/config overrides
 * @return {Promise<Object>}  Compatibility check result
 */
exports.validateStartupCompatibility = async (options = {}) => {
  return cutoverGuard.validateStartupCompatibility({
    configs,
    ...options
  });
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
    await cutoverGuard.validateStartupCompatibility({ configs });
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
      if (sentTaskCount > 0 || sendAttempted) {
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

  const dispatchTask = (task, taskIndex, inp, done) => {
    sendAttempted = true;
    const handleSendError = (err) => {
      const sendErr = err instanceof Error ? err : new Error(String(err));
      sendErr.sendAttempted = true;
      sendErr.sentTaskCount = sentTaskCount;
      sendErr.totalTaskCount = tasksLength;
      sendErr.taskIndex = taskIndex;
      if (isProvenPreSocketFailure(sendErr, { sendAttempted, sentTaskCount })) {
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
    try {
      const step = devUtils.sendMsg(org, mId, task, job, taskIndex, tasksLength);
      step(inp, (err, res) => {
        if (!err) {
          sentTaskCount += 1;
          return done(null, res);
        }
        return handleSendError(err);
      });
    } catch (syncErr) {
      return handleSendError(syncErr);
    }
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
              if (sentTaskCount > 0 || sendAttempted) {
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
        logger.error('Job error', { params: { job: job, err: error.message }, job: job });
        if (
          error.healthGateBlocked === true &&
          error.sentTaskCount === 0 &&
          error.sendAttempted !== true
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
          sentTaskCount: resolvedSentCount
        });
        const isAmbiguous =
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
          error.ambiguous === true ||
          error.sendAttempted === true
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
