'use strict';

const TASK_TIMEOUT_MS = 10000;
const DEFAULT_INTERVAL_MS = 60000;

function boundedErrorCode (value) {
  return typeof value === 'string' && /^[A-Z0-9_]{1,64}$/.test(value)
    ? value
    : 'RECONCILE_TICK_FAILED';
}

function increment (counts, key) {
  if (!Object.prototype.hasOwnProperty.call(counts, key)) {
    Object.defineProperty(counts, key, {
      value: 0, writable: true, enumerable: true, configurable: true
    });
  }
  counts[key]++;
}

class AppDiversionReconcileScheduler {
  constructor (options = {}) {
    this.configs = options.configs ?? (() => require('../configs')());
    this.model = options.model ?? (() => require('../models/appDiversionGenerations'));
    this.devices = options.devices ?? (() => require('../models/devices').devices);
    this.connections = options.connections ?? (() => require('../websocket/Connections')());
    this.logger = options.logger ?? null;
    this.createReconciler = options.createReconciler ??
      (opts => require('../appDiversion/reconcile').createAppDiversionReconciler(opts));
    this.senders = options.senders ?? null;
    this.intervalMs = options.intervalMs ?? null;
    this.handle = null;
    this.running = false;
  }

  get log () {
    this.logger ??= require('../logging/logging')({ module: module.filename, type: 'periodic' });
    return this.logger;
  }

  start () {
    const configs = this.configs();
    if (configs.get('linuxAppDiversionEnabled', 'boolean') !== true) {
      this.log.info('App diversion reconcile scheduler disabled');
      return false;
    }
    if (this.handle != null) {
      this.log.warn('App diversion reconcile scheduler already running');
      return true;
    }

    let intervalMs = this.intervalMs;
    if (intervalMs == null) {
      const period = configs.get('appDiversionReconcilePeriod', 'number');
      if (period == null) {
        intervalMs = DEFAULT_INTERVAL_MS;
      } else if (Number.isSafeInteger(period) && period >= 1000) {
        intervalMs = period;
      } else {
        this.log.error('Invalid app diversion reconcile interval');
        throw new Error('Invalid app diversion reconcile interval');
      }
    }
    if (!Number.isSafeInteger(intervalMs) || intervalMs < 1000) {
      this.log.error('Invalid app diversion reconcile interval');
      throw new Error('Invalid app diversion reconcile interval');
    }
    this.handle = setInterval(() => {
      this.runTick().catch(() => this.log.error('App diversion reconcile tick failed'));
    }, intervalMs);
    this.log.info('App diversion reconcile scheduler enabled', {
      params: { intervalMs }
    });
    return true;
  }

  stop () {
    if (this.handle != null) clearInterval(this.handle);
    this.handle = null;
  }

  async runTick () {
    if (this.running) return { skipped: 'busy' };
    this.running = true;
    try {
      const modelSource = typeof this.model === 'function' && !this.model.find
        ? this.model()
        : this.model;
      const model = modelSource.find ? modelSource : modelSource.appDiversionGenerations;
      const query = model.find({
        state: { $in: ['pending', 'error'] }
      }, {
        org: 1, device: 1, generation: 1, state: 1, errorCode: 1
      });
      const rows = await (typeof query.lean === 'function' ? query.lean() : query);
      if (!rows.length) {
        this.log.debug?.('App diversion reconcile tick found no generations');
        return { total: 0, states: {}, errors: {} };
      }

      const deviceSource = typeof this.devices === 'function' && !this.devices.findOne
        ? this.devices()
        : this.devices;
      const devicesModel = deviceSource.findOne ? deviceSource : deviceSource.devices;
      const connections = typeof this.connections === 'function'
        ? this.connections()
        : this.connections;
      const {
        createAppDiversionDeviceSender,
        createAppDiversionReconcileRecorder
      } = require('../appDiversion/wiring');
      const senders = this.senders ?? createAppDiversionDeviceSender({
        connections, timeoutMs: TASK_TIMEOUT_MS
      });
      const recorder = createAppDiversionReconcileRecorder({ logger: this.log });
      const configs = this.configs();
      const states = {};
      const errors = {};

      for (const row of rows) {
        let result;
        try {
          const deviceQuery = devicesModel.findOne(
            { _id: row.device, org: row.org }, { machineId: 1 }
          );
          const device = await (typeof deviceQuery?.lean === 'function'
            ? deviceQuery.lean()
            : deviceQuery);
          const machineId = device?.machineId;
          if (typeof machineId !== 'string' || !machineId.length ||
              connections.isConnected?.(machineId) === false) {
            increment(states, 'pending');
            increment(errors, 'UNSUPPORTED');
            continue;
          }
          const advertisement = await senders.fetchAdvertisement(machineId);
          const reconciler = this.createReconciler({
            generationModel: model,
            diversionModel: require('../models/appDiversions'),
            tunnelModel: require('../models/tunnels'),
            deviceModel: devicesModel,
            allowlist: require('../appDiversion/acceptedBuilds').ACCEPTED_BUILDS,
            isEnabled: () => configs.get('linuxAppDiversionEnabled', 'boolean') === true,
            taskTimeoutMs: TASK_TIMEOUT_MS,
            sendTask: (name, payload) => senders.sendTask(machineId, name, payload),
            enqueue: recorder
          });
          result = await reconciler.reconcileDevice({
            orgId: row.org,
            deviceId: row.device,
            advertisement
          });
        } catch (error) {
          result = { state: 'error', errorCode: 'RECONCILE_TICK_FAILED' };
        }
        const state = typeof result?.state === 'string' ? result.state : 'error';
        increment(states, state);
        if (typeof result?.errorCode === 'string' && result.errorCode.length > 0) {
          increment(errors, result.errorCode);
        }
      }

      const summary = { total: rows.length, states, errors };
      this.log.info('App diversion reconcile tick completed', { params: summary });
      return summary;
    } catch (error) {
      const code = boundedErrorCode(error?.errorCode || error?.code);
      this.log.error('App diversion reconcile tick failed', { params: { code } });
      return { failed: true };
    } finally {
      this.running = false;
    }
  }
}

let scheduler;
module.exports = function getAppDiversionReconcileScheduler () {
  scheduler ??= new AppDiversionReconcileScheduler();
  return scheduler;
};
module.exports.AppDiversionReconcileScheduler = AppDiversionReconcileScheduler;
