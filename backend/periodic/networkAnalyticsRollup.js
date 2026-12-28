'use strict';

function errorCode (value, fallback) {
  return (typeof value === 'string' || Number.isSafeInteger(value)) && value ? value : fallback;
}

class NetworkAnalyticsRollupScheduler {
  constructor (options = {}) {
    this.configs = options.configs ?? (() => require('../configs')());
    this.createWorker = options.createWorker ?? (opts =>
      require('../services/analyticsRollupWorker').createAnalyticsRollupWorker(opts));
    this.organizations = options.organizations ?? (() => require('../models/organizations'));
    this.logger = options.logger ?? null;
    this.clock = options.clock ?? (() => Date.now());
    this.intervalMs = options.intervalMs ?? null;
    this.alert = options.alert;
    this.handle = null;
    this.running = false;
  }

  get log () {
    this.logger ??= require('../logging/logging')({ module: module.filename, type: 'periodic' });
    return this.logger;
  }

  start () {
    const configs = this.configs();
    if (configs.get('networkAnalyticsEnabled', 'boolean') !== true) {
      this.log.info('Network Analytics rollup scheduler disabled');
      return false;
    }
    if (this.handle != null) {
      this.log.warn('Network Analytics rollup scheduler already running');
      return true;
    }

    let intervalMs = this.intervalMs;
    if (intervalMs == null) {
      const period = configs.get('networkAnalyticsRollupPeriod', 'number');
      intervalMs = Number.isSafeInteger(period) ? period : 60000;
    }
    if (!Number.isSafeInteger(intervalMs) || intervalMs < 1000) {
      this.log.warn('Invalid analytics rollup interval');
      throw new Error('Invalid analytics rollup interval');
    }
    this.handle = setInterval(() => {
      this.runTick().catch(() => this.log.error('Network Analytics rollup tick failed'));
    }, intervalMs);
    this.log.info('Network Analytics rollup scheduler enabled', { params: { intervalMs } });
    return true;
  }

  stop () {
    if (this.handle != null) clearInterval(this.handle);
    this.handle = null;
  }

  handleAlert (type, code, info) {
    if (this.alert) return this.alert(type, code, info);
    const level = type === 'warn' ? 'warn' : 'error';
    this.log[level]('Network Analytics rollup alert', { params: { code } });
  }

  async runTick () {
    if (this.running) {
      this.log.warn('Skipping analytics rollup tick while the previous tick is still running');
      return { skipped: 'busy' };
    }
    this.running = true;
    try {
      const source = this.organizations();
      const model = source.find ? source : source.organizations;
      const query = model.find({}, { _id: 1 });
      const docs = await (typeof query.lean === 'function' ? query.lean() : query);
      const orgs = docs.map(doc => String(doc._id));
      if (!orgs.length) return { skipped: 'no-orgs' };

      this.worker ??= this.createWorker({
        alert: (type, code, info) => this.handleAlert(type, code, info)
      });
      const reports = await this.worker.runOrgs({ orgs, now: this.clock() });
      if (!Array.isArray(reports)) {
        throw Object.assign(new Error('Invalid rollup reports'), { code: 'ROLLUP_BAD_REPORT' });
      }
      const errors = Object.create(null);
      let ok = 0;
      for (const report of reports) {
        if (report?.ok === true) {
          ok++;
          continue;
        }
        const code = errorCode(report?.error, 'ROLLUP_FAILED');
        errors[code] = (errors[code] || 0) + 1;
        const org = report?.org;
        const isId = typeof org === 'string' ||
          org?._bsontype === 'ObjectId' || org?._bsontype === 'ObjectID';
        this.handleAlert('warn', code, isId ? { org: String(org) } : {});
      }
      const summary = { total: reports.length, ok, failed: reports.length - ok, errors };
      this.log.info('Network Analytics rollup tick completed', { params: summary });
      return summary;
    } catch (err) {
      const error = errorCode(err?.code, 'ROLLUP_TICK_FAILED');
      this.log.error('Network Analytics rollup tick failed', { params: { code: error } });
      this.handleAlert('error', error, {});
      return { failed: true, error };
    } finally {
      this.running = false;
    }
  }
}

let scheduler;
module.exports = function getNetworkAnalyticsRollupScheduler () {
  scheduler ??= new NetworkAnalyticsRollupScheduler();
  return scheduler;
};
module.exports.NetworkAnalyticsRollupScheduler = NetworkAnalyticsRollupScheduler;
