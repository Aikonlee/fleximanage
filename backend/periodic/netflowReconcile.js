'use strict';

const { MAX_LEASE_MS, TASK_TIMEOUT_MS } = require('../netflow/reconcile');

const DEFAULT_INTERVAL_MS = 60000;
const DEFAULT_LEASE_MS = 110000;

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

class NetflowReconcileScheduler {
  constructor (options = {}) {
    this.configs = options.configs ?? (() => require('../configs')());
    this.model = options.model ?? (() => require('../models/netflowSettings'));
    this.devices = options.devices ?? (() => require('../models/devices').devices);
    this.connections = options.connections ?? (() => require('../websocket/Connections')());
    this.logger = options.logger ?? null;
    this.clock = options.clock ?? (() => Date.now());
    this.createReconciler = options.createReconciler ??
      (opts => require('../netflow/reconcile').createNetflowReconciler(opts));
    this.senders = options.senders ?? null;
    this.intervalMs = options.intervalMs ?? null;
    this.leaseMs = options.leaseMs ?? DEFAULT_LEASE_MS;
    this.handle = null;
    this.running = false;
  }

  get log () {
    this.logger ??= require('../logging/logging')({ module: module.filename, type: 'periodic' });
    return this.logger;
  }

  start () {
    const configs = this.configs();
    if (configs.get('netflowEnabled', 'boolean') !== true) {
      this.log.info('NetFlow reconcile scheduler disabled');
      return false;
    }
    if (this.handle != null) {
      this.log.warn('NetFlow reconcile scheduler already running');
      return true;
    }

    let intervalMs = this.intervalMs;
    if (intervalMs == null) {
      const period = configs.get('netflowReconcilePeriod', 'number');
      intervalMs = Number.isSafeInteger(period) && period >= 1000
        ? period
        : DEFAULT_INTERVAL_MS;
    }
    if (!Number.isSafeInteger(intervalMs) || intervalMs < 1000 ||
        !Number.isSafeInteger(this.leaseMs) || intervalMs >= this.leaseMs ||
        this.leaseMs > MAX_LEASE_MS) {
      this.log.error('Invalid NetFlow reconcile interval');
      throw new Error('Invalid NetFlow reconcile interval');
    }
    this.handle = setInterval(() => {
      this.runTick().catch(() => this.log.error('NetFlow reconcile tick failed'));
    }, intervalMs);
    this.log.info('NetFlow reconcile scheduler enabled', {
      params: { intervalMs, leaseMs: this.leaseMs }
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
      const modelSource = typeof this.model === 'function' ? this.model() : this.model;
      const model = modelSource.find ? modelSource : modelSource.netflowSettings;
      const query = model.find({
        $or: [{ enabled: true }, { state: { $in: ['pending', 'error'] } }]
      }, {
        org: 1, device: 1, revision: 1, enabled: 1, state: 1, appliedRevision: 1
      });
      const rows = await (typeof query.lean === 'function' ? query.lean() : query);
      if (!rows.length) {
        this.log.debug?.('NetFlow reconcile tick found no settings');
        return { total: 0, states: {}, errors: {} };
      }

      const deviceSource = typeof this.devices === 'function' ? this.devices() : this.devices;
      const devicesModel = deviceSource.findOne ? deviceSource : deviceSource.devices;
      const connections = typeof this.connections === 'function'
        ? this.connections()
        : this.connections;
      this.senders ??= require('../netflow/wiring')
        .createNetflowDeviceSender({ connections, timeoutMs: TASK_TIMEOUT_MS });
      const { createNetflowReconcileRecorder } = require('../netflow/wiring');
      const recorder = createNetflowReconcileRecorder({ logger: this.log });
      const states = {};
      const errors = {};

      for (const row of rows) {
        const deviceQuery = devicesModel.findOne(
          { _id: row.device, org: row.org }, { machineId: 1 }
        );
        const device = await (typeof deviceQuery.lean === 'function'
          ? deviceQuery.lean()
          : deviceQuery);
        const machineId = device?.machineId;
        let advertisement = null;
        if (typeof machineId === 'string' && machineId.length > 0 &&
            connections.isConnected(machineId) === true) {
          try {
            advertisement = await this.senders.fetchAdvertisement(machineId);
          } catch (error) {
            advertisement = null;
          }
        }

        let result;
        try {
          const reconciler = this.createReconciler({
            model,
            now: () => new Date(this.clock()),
            leaseMs: this.leaseMs,
            taskTimeoutMs: TASK_TIMEOUT_MS,
            sendTask: (name, payload) => this.senders.sendTask(machineId, name, payload),
            enqueue: recorder
          });
          result = await reconciler.reconcileDevice({
            orgId: row.org,
            deviceId: row.device,
            advertisement
          });
        } catch (error) {
          result = { state: 'error', errorCode: 'RECONCILE_FAILED' };
        }
        const state = typeof result?.state === 'string' ? result.state : 'error';
        increment(states, state);
        if (typeof result?.errorCode === 'string' && result.errorCode.length > 0) {
          increment(errors, result.errorCode);
        }
      }

      const summary = { total: rows.length, states, errors };
      this.log.info('NetFlow reconcile tick completed', { params: summary });
      return summary;
    } catch (error) {
      const code = boundedErrorCode(error?.errorCode || error?.code);
      this.log.error('NetFlow reconcile tick failed', { params: { code } });
      return { failed: true };
    } finally {
      this.running = false;
    }
  }
}

let scheduler;
module.exports = function getNetflowReconcileScheduler () {
  scheduler ??= new NetflowReconcileScheduler();
  return scheduler;
};
module.exports.NetflowReconcileScheduler = NetflowReconcileScheduler;
