const taskName = 'tunnel_self_healing';

const isAllowlisted = (num, allowlist) => allowlist.trim() === '' ||
  allowlist.split(',').some(entry => entry.trim() === String(num));

const evaluateObservation = (previous, endpoints, threshold) => {
  const safe = endpoints.length === 2 && endpoints.every(endpoint =>
    endpoint.isConnected === true && endpoint.status === 'running');
  const telemetry = safe && endpoints.every(endpoint => endpoint.tunnelStatus != null);
  const healthy = telemetry && endpoints.every(endpoint => endpoint.tunnelStatus === 'up');
  if (healthy) return { safe, telemetry, healthy, endpoints, state: {} };
  const failures = safe ? Math.min((previous.failures || 0) + 1, threshold) : 0;
  return { safe, telemetry, healthy, endpoints, state: { ...previous, failures } };
};

const shouldAttemptRecovery = (state, options, now) =>
  state.failures >= options.failureThreshold &&
  (state.attempts || 0) < options.maxAttempts &&
  (state.lastAttemptAt == null || now - state.lastAttemptAt >= options.cooldown);

const chooseRecoveryAction = (tunnel, observation, options) => {
  const { safe, healthy, state } = observation;
  if (!safe || healthy) return null;
  if (tunnel.isPending) {
    if (state.pendingCompleted) return null;
    return { action: 'activate-pending', reason: 'tunnel-pending' };
  }
  if (tunnel.deviceAconf !== true || tunnel.deviceBconf !== true) {
    return { action: 'add-tunnel', reason: 'endpoint-configuration-incomplete' };
  }
  if (state.addQueued && state.addJobsComplete !== true) return null;
  if (options.allowAgentRestart === true &&
      state.addQueued && state.addQueuedAt != null &&
      state.addJobsComplete === true &&
      options.now - state.addQueuedAt >= options.cooldown &&
      !state.restartAttempted) {
    const side = observation.endpoints[0].tunnelStatus !== 'up' ? 'deviceA' : 'deviceB';
    return { action: 'start-router', side, reason: 'still-down-after-add-tunnel' };
  }
  return { action: 'add-tunnel', reason: 'configured-tunnel-down' };
};

const getBlockReason = (tunnel, safe) => {
  if (!safe) return 'endpoint-unavailable';
  if (tunnel.pendingTunnelModification) return 'tunnel-modification-in-progress';
  if (!tunnel.org || tunnel.org.missing) return 'organization-unavailable';
  // The add-tunnel primitive generates PSK material when existing keys are absent.
  if (tunnel.encryptionMethod === 'psk' &&
      !['key1', 'key2', 'key3', 'key4'].every(key => tunnel.tunnelKeys?.[key])) {
    return 'missing-existing-tunnel-keys';
  }
  return null;
};

const createTask = (deps, options) => {
  const {
    periodic, ha, tunnels, devices, deviceStatus, activatePendingTunnelsOfDevice,
    sendAddTunnelsJobs, startRouter, logger, getJobById, now = Date.now
  } = deps;
  const states = new Map();
  let scanning = false;
  let started = false;

  const readEndpoints = tunnel => [tunnel.deviceA, tunnel.deviceB].map(device => {
    const machineId = device?.machineId;
    const live = machineId ? deviceStatus.getTunnelStatus(machineId, tunnel.num) : null;
    return {
      isConnected: device?.isConnected === true,
      status: machineId ? deviceStatus.getDeviceStatus(machineId)?.state : null,
      tunnelStatus: live?.status ?? null
    };
  });

  const observe = async (tunnel, key) => {
    const previous = states.get(key) || {};
    const params = {
      num: tunnel.num,
      org: tunnel.org?._id,
      devices: [tunnel.deviceA, tunnel.deviceB].map(device => ({
        id: device?._id, machineId: device?.machineId, name: device?.name
      }))
    };
    const log = (level, message, action, reason, attempt = previous.attempts || 0, extra = {}) =>
      logger[level](message, { params: { ...params, action, reason, attempt, ...extra } });

    try {
      const endpoints = readEndpoints(tunnel);
      const observation = evaluateObservation(previous, endpoints, options.failureThreshold);
      const { safe, healthy, state } = observation;
      log('debug', 'Tunnel recovery observation', null,
        healthy ? 'healthy' : safe ? 'unhealthy' : 'endpoint-unavailable',
        previous.attempts || 0, { endpoints, failures: state.failures || 0 });

      if (healthy) {
        states.delete(key);
        return;
      }
      states.set(key, state);
      const blocked = getBlockReason(tunnel, safe);
      if (blocked) {
        state.failures = 0;
        if (state.blocked !== blocked) log('warn', 'Tunnel recovery blocked', null, blocked);
        state.blocked = blocked;
        return;
      }
      delete state.blocked;

      if (state.addJobIds?.length && typeof getJobById === 'function') {
        try {
          const jobs = await Promise.all(state.addJobIds.map(id => getJobById(id)));
          state.addJobsComplete = jobs.length === state.addJobIds.length &&
            jobs.every(job => job && job._state === 'complete');
        } catch {
          state.addJobsComplete = false;
        }
      }

      const time = now();
      const decision = chooseRecoveryAction(tunnel, observation, { ...options, now: time });
      const previousAttempts = state.attempts || 0;
      const previousLastAttemptAt = state.lastAttemptAt;
      const previousFailures = state.failures || 0;
      if (state.failures >= options.failureThreshold &&
          (state.lastAttemptAt == null || time - state.lastAttemptAt >= options.cooldown) &&
          (!decision || state.attempts >= options.maxAttempts)) {
        if (!state.exhausted) {
          log('warn', 'Tunnel recovery exhausted', null,
            decision ? 'attempt-limit' : 'pending-release-already-attempted');
          state.exhausted = true;
        }
        return;
      }
      if (!decision || !shouldAttemptRecovery(state, options, time)) return;

      const { action, reason, side } = decision;
      const attempt = previousAttempts + 1;
      let dispatched = false;
      log('info', 'Dispatching tunnel recovery', action, reason, attempt, { side });

      const canDispatch = (candidate = tunnel) => {
        const live = readEndpoints(candidate);
        const observation = evaluateObservation({}, live, options.failureThreshold);
        const allowed = observation.safe && !observation.healthy &&
          (!side || live[side === 'deviceA' ? 0 : 1].tunnelStatus !== 'up');
        if (!allowed && !observation.healthy) {
          log('warn', 'Tunnel recovery blocked', action, 'endpoint-state-changed', attempt,
            { side });
        }
        return allowed;
      };

      try {
        if (action === 'activate-pending') {
          let completed = 0;
          let failed = false;
          for (const device of [tunnel.deviceA, tunnel.deviceB]) {
            if (!canDispatch()) {
              failed = true;
              break;
            }
            dispatched = true;
            try {
              await activatePendingTunnelsOfDevice(device);
              completed += 1;
            } catch {
              failed = true;
            }
          }
          state.pendingCompleted = completed === 2 && !failed;
          if (!state.pendingCompleted) throw new Error('pending-release-failed');
        } else if (action === 'add-tunnel') {
          dispatched = true;
          const jobs = await sendAddTunnelsJobs([{
            ...tunnel, advancedOptions: tunnel.advancedOptions || {}
          }], 'system', true);
          state.addQueued = jobs.length === 2;
          if (!state.addQueued) throw new Error('incomplete-add-dispatch');
          state.addJobIds = jobs.map(job => job.id).filter(id => id != null);
          state.addJobsComplete = false;
          state.addQueuedAt = time;
        } else {
          const device = await devices.findById(tunnel[side]._id);
          if (!canDispatch({ ...tunnel, [side]: device })) return;
          dispatched = true;
          state.restartAttempted = true;
          const result = await startRouter([device], { username: 'system' }, {
            org: tunnel.org._id.toString()
          });
          if (result.ids.length !== 1) throw new Error('incomplete-start-dispatch');
        }
      } catch {
        log('error', 'Tunnel recovery action failed', action, 'dispatch-failed', attempt, { side });
      } finally {
        if (dispatched) {
          state.attempts = attempt;
          state.lastAttemptAt = now();
          state.failures = 0;
        } else {
          state.attempts = previousAttempts;
          state.lastAttemptAt = previousLastAttemptAt;
          state.failures = previousFailures;
        }
      }
    } catch {
      states.set(key, { ...previous, failures: 0 });
      log('error', 'Tunnel recovery observation failed', null, 'observation-failed');
    }
  };

  const runTask = () => ha.runIfActive(async () => {
    if (scanning) return;
    scanning = true;
    try {
      const seen = new Set();
      const cursor = tunnels.find({
        isActive: true, peer: null
      }).populate(['deviceA', 'deviceB', {
        path: 'org', transform: (org, id) => org || { missing: true, _id: id }
      }]).lean().cursor();
      for await (const tunnel of cursor) {
        if (!isAllowlisted(tunnel.num, options.allowlist)) continue;
        const key = String(tunnel._id);
        seen.add(key);
        await observe(tunnel, key);
      }
      for (const key of states.keys()) {
        if (!seen.has(key)) states.delete(key);
      }
    } catch {
      for (const state of states.values()) state.failures = 0;
      logger.error('Tunnel recovery scan failed', { params: { reason: 'scan-failed' } });
    } finally {
      scanning = false;
    }
  });

  return {
    start () {
      if (started || options.enabled !== true) return;
      periodic.registerTask(taskName, runTask, options.interval);
      periodic.startTask(taskName);
      started = true;
    }
  };
};

let task;
const start = () => {
  const configs = require('../configs')();
  if (configs.get('tunnelSelfHealing') !== true) return;
  const logger = require('../logging/logging')({ module: module.filename, type: 'periodic' });
  const options = {
    enabled: true,
    interval: configs.get('tunnelSelfHealingInterval', 'number'),
    failureThreshold: configs.get('tunnelSelfHealingFailureThreshold', 'number'),
    cooldown: configs.get('tunnelSelfHealingCooldown', 'number'),
    maxAttempts: configs.get('tunnelSelfHealingMaxAttempts', 'number'),
    allowAgentRestart: configs.get('tunnelSelfHealingAllowAgentRestart'),
    allowlist: configs.get('tunnelSelfHealingAllowlist')
  };
  if (![options.interval, options.failureThreshold, options.maxAttempts]
    .every(value => Number.isSafeInteger(value) && value > 0) ||
    options.interval > 2147483647 ||
    !Number.isSafeInteger(options.cooldown) || options.cooldown < 0) {
    logger.error('Tunnel recovery disabled', { params: { reason: 'invalid-configuration' } });
    return;
  }

  if (!task) {
    const { activatePendingTunnelsOfDevice } = require('../deviceLogic/events');
    const deviceQueues = require('../utils/deviceQueue')(
      configs.get('kuePrefix'),
      configs.get('redisUrl')
    );
    task = createTask({
      periodic: require('./periodic')(),
      ha: require('../utils/highAvailability')(configs.get('redisUrl')),
      tunnels: require('../models/tunnels'),
      devices: require('../models/devices').devices,
      deviceStatus: require('./deviceStatus')(),
      activatePendingTunnelsOfDevice,
      sendAddTunnelsJobs: require('../deviceLogic/tunnels').sendAddTunnelsJobs,
      startRouter: require('../deviceLogic/start').apply,
      getJobById: deviceQueues.getJobById.bind(deviceQueues),
      logger
    }, options);
  }
  task.start();
};

module.exports = {
  start,
  createTask,
  isAllowlisted,
  evaluateObservation,
  shouldAttemptRecovery,
  chooseRecoveryAction
};
