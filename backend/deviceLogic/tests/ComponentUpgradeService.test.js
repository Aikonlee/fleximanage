'use strict';

jest.mock('../ComponentDispatchService', () => class MockDispatchService {
  constructor (options) {
    this.options = options;
    this.input = null;
  }

  async dispatch (input) {
    this.input = input;
    return {
      jobId: 123,
      leaseId: 'lease-1',
      deviceUuid: input.deviceUuid,
      package: 'flexiwan-agent',
      version: '6.6.7-1'
    };
  }
});

const ComponentUpgradeService = require('../ComponentUpgradeService');

const first = '123e4567-e89b-42d3-a456-426614174000';
const second = '123e4567-e89b-42d3-a456-426614174001';
const actor = 'admin-user';
const verified = {
  package: 'flexiwan-agent',
  component_version: '6.6.7-1',
  sha256: '583d0d001371a80de4067b416b97160a976d4a826b12ca1c41c0ea7736eb095e',
  architecture: 'amd64',
  device_release: '6.6.7',
  filename: 'flexiwan-agent_amd64.deb'
};

function setup ({
  status = 'active',
  allowed = [first],
  current = '6.6.7-1',
  agentVersion = current,
  deviceVersion = current,
  approved = true,
  supported = true
} = {}) {
  const state = {
    _id: 'component-candidate',
    status,
    allowedDeviceUuids: [...allowed],
    version: '6.6.7-1',
    revision: 1
  };
  const candidateService = {
    read: jest.fn(async () => structuredClone(state)),
    allowDevice: jest.fn(async ({ deviceUuid }) => {
      state.allowedDeviceUuids.push(deviceUuid);
      state.revision += 1;
      return structuredClone(state);
    }),
    resume: jest.fn(async () => {
      state.status = 'active';
      state.revision += 1;
      return structuredClone(state);
    }),
    schedule: jest.fn(async input => {
      state.revision += 1;
      return structuredClone(state);
    })
  };
  const device = {
    _id: second,
    versions: { agent: agentVersion, device: deviceVersion },
    isApproved: approved,
    machineId: approved ? 'machine-1' : ''
  };
  const devices = {
    findById: jest.fn(id => ({
      lean: async () => (id === second ? device : null)
    }))
  };
  const service = new ComponentUpgradeService({
    candidateService,
    devices,
    verifierOptions: { verifierPath: '/tmp/verifier.py' },
    verifier: jest.fn(async () => verified),
    clock: () => new Date('2026-01-01T00:00:00Z'),
    agentSupportsComponentInstall: supported
  });
  return { service, candidateService, devices };
}

test('checks the pinned candidate and compares it with the device version', async () => {
  const { service } = setup({ current: '6.6.2' });
  const result = await service.check({ deviceUuid: second });

  expect(result.currentVersion).toBe('6.6.2');
  expect(result.hasUpdate).toBe(true);
  expect(result.candidate).toMatchObject({
    package: 'flexiwan-agent',
    version: '6.6.7-1',
    sha256: verified.sha256,
    deviceRelease: '6.6.7'
  });
  expect(result.minimumAgentVersion).toBe('6.6.7-1');
  expect(result.canComponentUpgrade).toBe(false);
  expect(result.agentSupportsComponentInstall).toBe(true);
  expect(result.currentAgentSupported).toBe(false);
  expect(result.registered).toBe(true);
  expect(result.registeredVersion).toBe('6.6.7-1');
  expect(result.allowlisted).toBe(false);
});

test('reports no update when the device is already on the pinned version', async () => {
  const { service } = setup({ current: '6.6.7-1' });
  const result = await service.check({ deviceUuid: second });

  expect(result.hasUpdate).toBe(false);
  expect(result.canComponentUpgrade).toBe(true);
  expect(result.agentSupportsComponentInstall).toBe(true);
  expect(result.currentAgentSupported).toBe(true);
  expect(result.registeredVersion).toBe('6.6.7-1');
  expect(result.currentVersion).toBe('6.6.7-1');
});

test('check requires the agent install support flag', async () => {
  const { service } = setup({ supported: false });
  const result = await service.check({ deviceUuid: second });

  expect(result.agentSupportsComponentInstall).toBe(false);
  expect(result.canComponentUpgrade).toBe(false);
});

test('check and upgrade refuse a paused candidate', async () => {
  const { service, candidateService } = setup({ status: 'paused' });
  const checked = await service.check({ deviceUuid: second });

  expect(checked.candidateStatus).toBe('paused');
  expect(checked.canComponentUpgrade).toBe(false);
  await expect(service.upgradeDevice({
    deviceUuid: second,
    expectedVersion: '6.6.7-1',
    allowDevice: true,
    actor
  })).rejects.toMatchObject({ status: 409 });
  expect(candidateService.allowDevice).not.toHaveBeenCalled();
  expect(candidateService.resume).not.toHaveBeenCalled();
});

test('check and upgrade fail closed when the agent version is missing', async () => {
  const { service, candidateService } = setup({
    agentVersion: '',
    deviceVersion: '6.6.7-1'
  });
  const checked = await service.check({ deviceUuid: second });

  expect(checked.currentVersion).toBe('');
  expect(checked.canComponentUpgrade).toBe(false);
  expect(checked.hasUpdate).toBe(true);
  await expect(service.upgradeDevice({
    deviceUuid: second,
    expectedVersion: '6.6.7-1',
    allowDevice: true,
    actor
  })).rejects.toMatchObject({ status: 409 });
  expect(candidateService.allowDevice).not.toHaveBeenCalled();
});

test('upgrade refuses a device that is not approved before allowlisting', async () => {
  const { service, candidateService } = setup({ approved: false });
  await expect(service.upgradeDevice({
    deviceUuid: second,
    expectedVersion: '6.6.7-1',
    allowDevice: true,
    actor
  })).rejects.toMatchObject({ status: 409 });
  expect(candidateService.allowDevice).not.toHaveBeenCalled();
});

test('upgrade refuses a device outside the allowlist unless explicitly allowed', async () => {
  const { service, candidateService } = setup();
  await expect(service.upgradeDevice({
    deviceUuid: second,
    expectedVersion: '6.6.7-1',
    actor
  }))
    .rejects.toMatchObject({ status: 403 });
  expect(candidateService.allowDevice).not.toHaveBeenCalled();
  expect(candidateService.schedule).not.toHaveBeenCalled();
});

test('upgrade refuses a different checked candidate version', async () => {
  const { service, candidateService } = setup();
  await expect(service.upgradeDevice({
    deviceUuid: second,
    expectedVersion: '9.9.9',
    allowDevice: true,
    actor
  })).rejects.toMatchObject({ status: 409 });
  expect(candidateService.allowDevice).not.toHaveBeenCalled();
  expect(candidateService.schedule).not.toHaveBeenCalled();
});

test('upgrade refuses an older agent instead of dispatching a doomed job', async () => {
  const { service, candidateService } = setup({ current: '6.6.2' });
  await expect(service.upgradeDevice({
    deviceUuid: second,
    expectedVersion: '6.6.7-1',
    allowDevice: true,
    actor
  })).rejects.toMatchObject({ status: 409 });
  expect(candidateService.allowDevice).not.toHaveBeenCalled();
  expect(candidateService.schedule).not.toHaveBeenCalled();
});

test('upgrade adds the device to the allowlist, resumes, schedules and dispatches', async () => {
  const { service, candidateService } = setup();
  const result = await service.upgradeDevice({
    deviceUuid: second,
    expectedVersion: '6.6.7-1',
    allowDevice: true,
    actor
  });

  expect(candidateService.allowDevice).toHaveBeenCalledWith({ deviceUuid: second, actor });
  expect(candidateService.resume).not.toHaveBeenCalled();
  expect(candidateService.schedule).toHaveBeenCalledWith({
    deviceUuid: second,
    scheduledAt: new Date('2026-01-01T00:00:00Z'),
    actor
  });
  expect(result).toMatchObject({
    jobId: 123,
    deviceUuid: second,
    candidateVersion: '6.6.7-1',
    currentVersion: '6.6.7-1'
  });
});

test('upgrade does not resume or re-allow an already eligible device', async () => {
  const { service, candidateService } = setup({ status: 'active', allowed: [second] });
  const result = await service.upgradeDevice({
    deviceUuid: second,
    expectedVersion: '6.6.7-1',
    actor
  });

  expect(candidateService.allowDevice).not.toHaveBeenCalled();
  expect(candidateService.resume).not.toHaveBeenCalled();
  expect(candidateService.schedule).toHaveBeenCalledTimes(1);
  expect(result.jobId).toBe(123);
});

test('check returns 404 for an unknown device', async () => {
  const { service } = setup();
  await expect(service.check({ deviceUuid: '123e4567-e89b-42d3-a456-426614174003' }))
    .rejects.toMatchObject({ status: 404 });
});
