'use strict';

const createError = require('http-errors');
const logger = require('../logging/logging')({ module: module.filename, type: 'req' });

const MAX_LEASE_MS = 300_000;

class ComponentDispatchService {
  constructor ({
    candidateService,
    deviceQueues,
    devices,
    clock = () => new Date(),
    maxLeaseMs = MAX_LEASE_MS,
    agentSupportsComponentInstall = false
  } = {}) {
    this.candidateService = candidateService;
    this.deviceQueues = deviceQueues;
    this.devices = devices;
    this.clock = clock;
    this.maxLeaseMs = maxLeaseMs;
    this.agentSupportsComponentInstall = agentSupportsComponentInstall;
    this.logger = logger;
  }

  async dispatch ({ deviceUuid, actor }) {
    if (!this.agentSupportsComponentInstall) {
      throw createError(503, 'Component installation is not enabled on the agent');
    }
    const leaseResult = await this.candidateService.acquireLease({
      deviceUuid,
      actor,
      ttlMs: this.maxLeaseMs,
      allowDispatch: true
    });
    if (!leaseResult.lease || !leaseResult.dispatchAllowed) {
      if (leaseResult.lease) await this._releaseLease(leaseResult.lease, actor);
      throw createError(409, 'Device is not eligible for component dispatch');
    }

    const lease = leaseResult.lease;
    const device = await this.devices.findById(deviceUuid).lean();
    if (!device) {
      await this._releaseLease(lease, actor);
      throw createError(404, 'Device not found');
    }
    if (!device.isApproved) {
      await this._releaseLease(lease, actor);
      throw createError(409, 'Device is not approved');
    }
    if (!device.machineId) {
      await this._releaseLease(lease, actor);
      throw createError(409, 'Device has no machineId');
    }
    if (device.upgradeSchedule?.jobQueued) {
      await this._releaseLease(lease, actor);
      throw createError(409, 'Device already has a pending device upgrade');
    }

    const pin = this.candidateService.PIN;
    const params = {
      package: pin.packageName,
      version: pin.version,
      sha256: pin.sha256,
      debUrl: pin.debUrl,
      deviceRelease: '6.6.7',
      expectedVersion: pin.version
    };

    try {
      const job = await this.deviceQueues.addJob(
        device.machineId,
        actor,
        device.org,
        {
          title: `Component install flexiwan-agent ${pin.version}`,
          tasks: [{
            entity: 'agent',
            message: 'component-install',
            params
          }]
        },
        true,
        { priority: 'high', attempts: 1, removeOnComplete: false },
        (jobId) => this._releaseLease(lease, actor).catch((err) => {
          this.logger.warn('Failed to release component lease on completion', {
            params: { jobId, message: err.message }
          });
        })
      );
      job.on('failed', () => {
        this._releaseLease(lease, actor).catch((err) => {
          this.logger.warn('Failed to release component lease on failure', {
            params: { jobId: job.id, message: err.message }
          });
        });
      });
      job.on('removed', () => {
        this._releaseLease(lease, actor).catch((err) => {
          this.logger.warn('Failed to release component lease on removal', {
            params: { jobId: job.id, message: err.message }
          });
        });
      });
      return {
        jobId: job.id,
        leaseId: lease.id,
        deviceUuid,
        package: pin.packageName,
        version: pin.version
      };
    } catch (err) {
      await this._releaseLease(lease, actor);
      throw err;
    }
  }

  async _releaseLease (lease, actor) {
    try {
      await this.candidateService.releaseLease({
        deviceUuid: lease.deviceUuid,
        leaseId: lease.id,
        actor
      });
    } catch (err) {
      this.logger.warn('Component lease already stale or invalid', {
        params: { leaseId: lease.id, message: err.message }
      });
    }
  }
}

module.exports = ComponentDispatchService;
