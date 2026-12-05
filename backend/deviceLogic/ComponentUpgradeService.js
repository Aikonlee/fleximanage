'use strict';

const createError = require('http-errors');

const ComponentDispatchService = require('./ComponentDispatchService');
const { verifyCandidate } = require('./ComponentReleaseVerifier');
const { compareVersions } = require('./componentVersion');

async function findDevice (devices, deviceUuid) {
  try {
    return await devices.findById(deviceUuid).lean();
  } catch (err) {
    if (err && err.name === 'CastError') return null;
    throw err;
  }
}

class ComponentUpgradeService {
  constructor ({
    candidateService,
    devices,
    deviceQueues,
    verifierOptions,
    verifier = verifyCandidate,
    clock = () => new Date(),
    agentSupportsComponentInstall = false,
    maxLeaseMs = 300_000
  } = {}) {
    this.candidateService = candidateService;
    this.devices = devices;
    this.deviceQueues = deviceQueues;
    this.verifierOptions = verifierOptions;
    this.verifier = verifier;
    this.clock = clock;
    this.agentSupportsComponentInstall = agentSupportsComponentInstall;
    this.maxLeaseMs = maxLeaseMs;
  }

  async check ({ deviceUuid }) {
    const device = await findDevice(this.devices, deviceUuid);
    if (!device) throw createError(404, 'Device not found');

    const currentVersion = device.versions?.agent || '';
    const verified = await this.verifier(this.verifierOptions);
    const candidate = {
      package: verified.package,
      version: verified.component_version,
      sha256: verified.sha256,
      architecture: verified.architecture,
      deviceRelease: verified.device_release,
      filename: verified.filename,
      verifiedAt: new Date()
    };

    const state = await this.candidateService.read();
    const candidateReady = Boolean(state && state.version === candidate.version);
    const currentAgentSupported = compareVersions(currentVersion, candidate.version) >= 0;
    const agentSupportsComponentInstall = Boolean(this.agentSupportsComponentInstall);
    return {
      currentVersion,
      candidate,
      minimumAgentVersion: candidate.version,
      registeredVersion: state?.version || null,
      candidateStatus: state?.status || null,
      canComponentUpgrade: Boolean(
        candidateReady && state.status === 'active' &&
        agentSupportsComponentInstall && currentAgentSupported
      ),
      agentSupportsComponentInstall,
      currentAgentSupported,
      registered: Boolean(state),
      allowlisted: Boolean(state?.allowedDeviceUuids?.includes(deviceUuid)),
      hasUpdate: compareVersions(candidate.version, currentVersion) > 0,
      checkedAt: new Date()
    };
  }

  async upgradeDevice ({ deviceUuid, expectedVersion, allowDevice: allow = false, actor }) {
    if (!actor || !actor.trim()) throw createError(403, 'An authenticated user ID is required');

    const device = await findDevice(this.devices, deviceUuid);
    if (!device) throw createError(404, 'Device not found');

    const state = await this.candidateService.read();
    if (!state) throw createError(409, 'Component candidate is not registered');
    if (expectedVersion !== state.version) {
      throw createError(409, 'Component candidate changed; re-run the check before upgrading');
    }
    if (!this.agentSupportsComponentInstall) {
      throw createError(409, 'Component install is not enabled on the agent control plane');
    }
    if (state.status !== 'active') {
      throw createError(
        409,
        'Component candidate is paused; resume it explicitly before upgrading'
      );
    }
    if (!device.isApproved) {
      throw createError(409, 'Device is not approved for component upgrade');
    }
    if (!device.machineId) {
      throw createError(409, 'Device has no machineId');
    }
    if (device.upgradeSchedule?.jobQueued) {
      throw createError(409, 'Device already has a pending device upgrade');
    }

    const currentVersion = device.versions?.agent || '';
    if (compareVersions(currentVersion, state.version) < 0) {
      throw createError(409,
        `Agent version ${currentVersion} is older than the component ${state.version}; ` +
        'component-install cannot bootstrap this device. ' +
        'Use a device-level upgrade or an approved bootstrap path.'
      );
    }

    if (!state.allowedDeviceUuids.includes(deviceUuid)) {
      if (!allow) throw createError(403, 'Device is not allowlisted for the component upgrade');
      await this.candidateService.allowDevice({ deviceUuid, actor });
    }

    await this.candidateService.schedule({
      deviceUuid,
      scheduledAt: this.clock(),
      actor
    });

    const dispatchService = new ComponentDispatchService({
      candidateService: this.candidateService,
      deviceQueues: this.deviceQueues,
      devices: this.devices,
      clock: this.clock,
      maxLeaseMs: this.maxLeaseMs,
      agentSupportsComponentInstall: this.agentSupportsComponentInstall
    });
    const result = await dispatchService.dispatch({ deviceUuid, actor });

    return {
      ...result,
      currentVersion: device.versions?.agent || device.versions?.device || '',
      candidateVersion: state.version
    };
  }
}

module.exports = ComponentUpgradeService;
