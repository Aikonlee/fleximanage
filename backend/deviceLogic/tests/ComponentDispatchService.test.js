'use strict';

const ComponentCandidateService = require('../ComponentCandidateService');
const ComponentDispatchService = require('../ComponentDispatchService');

const deviceUuid = '123e4567-e89b-42d3-a456-426614174000';
const lease = {
  id: 'lease-1',
  deviceUuid,
  acquiredAt: new Date('2026-12-05T00:00:00Z'),
  expiresAt: new Date('2026-12-05T00:05:00Z')
};

function setup (overrides = {}) {
  const candidateService = {
    PIN: ComponentCandidateService.PIN,
    acquireLease: jest.fn().mockResolvedValue({ lease, dispatchAllowed: true }),
    releaseLease: jest.fn().mockResolvedValue(undefined),
    ...overrides.candidateService
  };
  const device = {
    _id: deviceUuid,
    machineId: 'machine-1',
    org: 'org-1',
    isApproved: true,
    isConnected: true,
    versions: { device: '6.6.2' },
    ...overrides.device
  };
  const devices = {
    findById: jest.fn().mockReturnValue({ lean: async () => device })
  };
  let addJobArgs;
  const job = { id: 'job-1', on: jest.fn() };
  const deviceQueues = {
    addJob: jest.fn(async (...args) => {
      addJobArgs = args;
      return job;
    })
  };
  const service = new ComponentDispatchService({
    candidateService,
    deviceQueues,
    devices,
    agentSupportsComponentInstall: true
  });
  return { service, candidateService, deviceQueues, devices, job, getAddJobArgs: () => addJobArgs };
}

test('refuses dispatch when the agent component installer is not enabled', async () => {
  const { service, deviceQueues } = setup();
  service.agentSupportsComponentInstall = false;

  await expect(service.dispatch({ deviceUuid, actor: 'admin' }))
    .rejects.toMatchObject({ status: 503 });
  expect(deviceQueues.addJob).not.toHaveBeenCalled();
});

test('dispatches an explicit component job and returns the lease/job ids', async () => {
  const { service, candidateService, deviceQueues, getAddJobArgs } = setup();
  const result = await service.dispatch({ deviceUuid, actor: 'admin' });

  expect(candidateService.acquireLease).toHaveBeenCalledWith({
    deviceUuid,
    actor: 'admin',
    ttlMs: 300_000,
    allowDispatch: true
  });
  expect(deviceQueues.addJob).toHaveBeenCalledTimes(1);
  const [machineId, actor, org, data, response, options, onComplete] = getAddJobArgs();
  expect(machineId).toBe('machine-1');
  expect(actor).toBe('admin');
  expect(org).toBe('org-1');
  expect(data.tasks[0].entity).toBe('agent');
  expect(data.tasks[0].message).toBe('component-install');
  expect(data.tasks[0].params).toMatchObject({
    package: 'flexiwan-agent',
    version: '6.6.7-1',
    sha256: ComponentCandidateService.PIN.sha256,
    debUrl: ComponentCandidateService.PIN.debUrl
  });
  expect(response).toBe(true);
  expect(options.priority).toBe('high');
  expect(options.attempts).toBe(1);
  expect(options.removeOnComplete).toBe(false);
  expect(typeof onComplete).toBe('function');
  expect(result).toMatchObject({ jobId: 'job-1', leaseId: lease.id, deviceUuid });
});

test('rejects when the candidate lease is not dispatch-eligible', async () => {
  const { service, deviceQueues } = setup({
    candidateService: {
      acquireLease: jest.fn().mockResolvedValue({ lease, dispatchAllowed: false })
    }
  });

  await expect(service.dispatch({ deviceUuid, actor: 'admin' }))
    .rejects.toMatchObject({ status: 409 });
  expect(deviceQueues.addJob).not.toHaveBeenCalled();
});

test('releases the lease when the device is not found', async () => {
  const { service, candidateService, devices } = setup();
  devices.findById.mockReturnValue({ lean: async () => null });

  await expect(service.dispatch({ deviceUuid, actor: 'admin' }))
    .rejects.toMatchObject({ status: 404 });
  expect(candidateService.releaseLease).toHaveBeenCalledWith({
    deviceUuid,
    leaseId: lease.id,
    actor: 'admin'
  });
});

test('releases the lease when the device is not approved', async () => {
  const { service, candidateService } = setup({
    device: { isApproved: false }
  });

  await expect(service.dispatch({ deviceUuid, actor: 'admin' }))
    .rejects.toMatchObject({ status: 409 });
  expect(candidateService.releaseLease).toHaveBeenCalled();
});

test('releases the lease when a device upgrade is already pending', async () => {
  const { service, candidateService } = setup({
    device: { upgradeSchedule: { jobQueued: true } }
  });

  await expect(service.dispatch({ deviceUuid, actor: 'admin' }))
    .rejects.toMatchObject({ status: 409 });
  expect(candidateService.releaseLease).toHaveBeenCalled();
});

test('releases the lease and propagates enqueue failure', async () => {
  const { service, candidateService, deviceQueues } = setup();
  deviceQueues.addJob.mockRejectedValueOnce(new Error('queue down'));

  await expect(service.dispatch({ deviceUuid, actor: 'admin' }))
    .rejects.toThrow('queue down');
  expect(candidateService.releaseLease).toHaveBeenCalledWith({
    deviceUuid,
    leaseId: lease.id,
    actor: 'admin'
  });
});
