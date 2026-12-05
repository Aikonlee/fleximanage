'use strict';

jest.mock('../applyUpgrade', () => {
  throw new Error('Candidate control plane loaded the legacy dispatcher');
});
jest.mock('../DevSwVersionUpdateManager', () => {
  throw new Error('Candidate control plane loaded the legacy deviceSwVersions manager');
});

jest.mock('../../models/deviceSwVersions', () => {
  throw new Error('Candidate control plane loaded the legacy deviceSwVersions model');
}, { virtual: true });

jest.mock('../../mongoConns.js', () => {
  const mainDB = require('mongoose').createConnection();
  return () => ({ getMainDB: () => mainDB });
}, { virtual: true });

const mainDB = require('../../mongoConns.js')().getMainDB();
const ComponentCandidate = require('../../models/ComponentCandidate');
const ComponentCandidateService = require('../ComponentCandidateService');

const first = '123e4567-e89b-42d3-a456-426614174000';
const second = '123e4567-e89b-42d3-a456-426614174001';
const outsider = '123e4567-e89b-42d3-a456-426614174002';
const actor = 'operator';
const start = Date.parse('2026-01-01T00:00:00Z');
const verified = {
  package: 'flexiwan-agent',
  component_version: '6.6.7-1',
  sha256: '583d0d001371a80de4067b416b97160a976d4a826b12ca1c41c0ea7736eb095e',
  debUrl: 'https://deb.opensource-opennetworking.org/current/pool/main/' +
      'f/flexiwan-agent/' +
      '583d0d001371a80de4067b416b97160a976d4a826b12ca1c41c0ea7736eb095e/' +
      'flexiwan-agent_amd64.deb'
};

function setup () {
  let now = start;
  let record;
  const model = {
    create: jest.fn(async fields => {
      if (record) throw new Error('Duplicate candidate');
      const document = new ComponentCandidate(fields);
      await document.validate();
      record = document.toObject();
      return structuredClone(record);
    }),
    findById: jest.fn(id => ({
      lean: async () => id === record?._id ? structuredClone(record) : null
    })),
    findOneAndUpdate: jest.fn((filter, update) => ({
      lean: async () => {
        if (!Object.entries(filter).every(([key, value]) => record[key] === value)) {
          return null;
        }
        if (update.$addToSet) {
          for (const [key, value] of Object.entries(update.$addToSet)) {
            if (!record[key].includes(value)) record[key].push(value);
          }
        }
        Object.assign(record, structuredClone(update.$set || {}));
        record.revision += update.$inc.revision;
        record.audit.push(structuredClone(update.$push.audit));
        return structuredClone(record);
      }
    }))
  };
  const verifier = jest.fn().mockResolvedValue(verified);
  const service = new ComponentCandidateService({ model, verifier, clock: () => new Date(now) });
  return {
    service,
    model,
    verifier,
    advance: ms => { now += ms; },
    read: () => structuredClone(record),
    corruptPin: () => { record.version = '6.6.7'; }
  };
}

const register = service => service.register({ allowedDeviceUuids: [first, second], actor });
const schedule = (service, deviceUuid, scheduledAt = new Date(start)) =>
  service.schedule({ deviceUuid, scheduledAt, actor });
const acquire = (service, deviceUuid) => service.acquireLease({ deviceUuid, actor, ttlMs: 1000 });

async function activate (service) {
  await register(service);
  await schedule(service, first);
  await schedule(service, second);
  await service.resume({ actor });
}

test('registers the candidate model on the main DB connection', () => {
  expect(ComponentCandidate.db).toBe(mainDB);
  expect(mainDB.models.ComponentCandidate).toBe(ComponentCandidate);
});

test('persists a verified candidate in its own collection, initially paused', async () => {
  const { service, verifier, read } = setup();
  await register(service);
  expect(verifier).toHaveBeenCalledTimes(1);
  expect(ComponentCandidate.collection.collectionName).toBe('componentCandidates');
  expect(read()).toMatchObject({
    status: 'paused',
    allowedDeviceUuids: [first, second],
    packageName: verified.package,
    version: verified.component_version,
    sha256: verified.sha256,
    debUrl: verified.debUrl,
    audit: [{ action: 'registered', actor, at: new Date(start) }]
  });
  await expect(register(service)).rejects.toThrow('Duplicate candidate');
});

test.each(['package', 'component_version', 'sha256', 'debUrl'])(
  'rejects a mismatched %s', async field => {
    const { service, model, verifier } = setup();
    verifier.mockResolvedValue({ ...verified, [field]: 'wrong' });
    await expect(register(service)).rejects.toThrow('pinned');
    expect(model.create).not.toHaveBeenCalled();
  }
);

test('rejects verification failure and invalid allowlists without persisting', async () => {
  const { service, model, verifier } = setup();
  for (const allowedDeviceUuids of [[], ['*'], [first, first]]) {
    await expect(service.register({ allowedDeviceUuids, actor })).rejects.toThrow();
  }
  expect(verifier).not.toHaveBeenCalled();
  verifier.mockRejectedValue(new Error('Verification failed'));
  await expect(register(service)).rejects.toThrow('Verification failed');
  expect(model.create).not.toHaveBeenCalled();
});

test('requires authorization, a due schedule, active state and the persisted pin', async () => {
  const { service, advance, corruptPin } = setup();
  await register(service);
  await expect(schedule(service, outsider)).rejects.toThrow('allowlisted');
  await expect(acquire(service, 'invalid')).rejects.toThrow('UUID');
  await schedule(service, first, new Date(start + 500));
  await expect(acquire(service, first)).rejects.toThrow('eligible');
  await service.resume({ actor });
  await expect(acquire(service, first)).rejects.toThrow('eligible');
  await expect(acquire(service, second)).rejects.toThrow('eligible');
  await expect(acquire(service, outsider)).rejects.toThrow('allowlisted');
  advance(500);
  corruptPin();
  await expect(acquire(service, first)).rejects.toThrow('pinned');
});

test('allows an explicit dispatcher to reserve a dispatch lease', async () => {
  const { service, advance } = setup();
  await register(service);
  await schedule(service, first, new Date(start));
  await service.resume({ actor });
  advance(500);

  const result = await service.acquireLease({
    deviceUuid: first,
    actor,
    ttlMs: 1000,
    allowDispatch: true
  });
  expect(result.dispatchAllowed).toBe(true);
  await service.releaseLease({ deviceUuid: first, leaseId: result.lease.id, actor });
});

test('accepts a 24-character device ObjectId', async () => {
  const { service } = setup();
  const objectId = '6b0e512008fefa2565923d72';
  await service.register({ allowedDeviceUuids: [objectId], actor });
  await service.schedule({ deviceUuid: objectId, scheduledAt: new Date(start), actor });
  await service.resume({ actor });
  const result = await service.acquireLease({
    deviceUuid: objectId,
    actor,
    ttlMs: 1000,
    allowDispatch: true
  });
  expect(result.dispatchAllowed).toBe(true);
});

test('allows only one concurrent lease and never authorizes dispatch', async () => {
  const { service, read } = setup();
  await activate(service);
  const attempts = await Promise.allSettled([acquire(service, first), acquire(service, second)]);
  const successes = attempts.filter(result => result.status === 'fulfilled');
  expect(successes).toHaveLength(1);
  expect(successes[0].value).toMatchObject({ lease: read().lease, dispatchAllowed: false });
  expect(read().audit.filter(entry => entry.action === 'leased')).toHaveLength(1);
  await expect(acquire(service, read().lease.deviceUuid)).rejects.toThrow('already active');
});

test('pause blocks eligibility and resume preserves the one-device lease', async () => {
  const { service, read } = setup();
  await activate(service);
  const { lease } = await acquire(service, first);
  await service.pause({ actor });
  await expect(acquire(service, second)).rejects.toThrow('eligible');
  await service.resume({ actor });
  await expect(acquire(service, second)).rejects.toThrow('already active');
  await expect(schedule(service, first)).rejects.toThrow('live lease');
  await expect(service.releaseLease({ deviceUuid: second, leaseId: lease.id, actor }))
    .rejects.toThrow('stale');
  await service.releaseLease({ deviceUuid: first, leaseId: lease.id, actor });
  await expect(service.releaseLease({ deviceUuid: first, leaseId: lease.id, actor }))
    .rejects.toThrow('stale');
  await acquire(service, second);
  expect(read().audit.map(entry => entry.action)).toEqual([
    'registered', 'scheduled', 'scheduled', 'resumed', 'leased', 'paused', 'resumed',
    'released', 'leased'
  ]);
});

test('rejects expired leases and prevents an old token from releasing a replacement', async () => {
  const { service, advance, read } = setup();
  await activate(service);
  const { lease } = await acquire(service, first);
  advance(1000);
  const release = () => service.releaseLease({ deviceUuid: first, leaseId: lease.id, actor });
  await expect(release()).rejects.toThrow('stale');
  const replacement = await acquire(service, first);
  await expect(release()).rejects.toThrow('stale');
  expect(read().lease.id).toBe(replacement.lease.id);
});

test('read returns null before a candidate is registered', async () => {
  const { service } = setup();
  await expect(service.read()).resolves.toBeNull();
});

test('can explicitly allow a new device with an audit entry', async () => {
  const { service, read } = setup();
  await service.register({ allowedDeviceUuids: [first], actor });

  const updated = await service.allowDevice({ deviceUuid: second, actor });
  expect(updated.allowedDeviceUuids).toEqual([first, second]);
  expect(read().allowedDeviceUuids).toEqual([first, second]);
  expect(read().audit.at(-1)).toMatchObject({
    action: 'allowed', deviceUuid: second, actor
  });

  const again = await service.allowDevice({ deviceUuid: second, actor });
  expect(again).toEqual(read());
  expect(read().audit.filter(entry => entry.action === 'allowed')).toHaveLength(1);
});
