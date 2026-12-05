'use strict';

jest.mock('../../mongoConns.js', () => {
  const main = require('mongoose').createConnection();
  return () => ({ getMainDB: () => main });
});
jest.mock('../ComponentReleaseVerifier', () => ({ verifyCandidate: jest.fn() }));

const { mongo: { BSON, MongoServerError } } = require('mongoose');
const { verifyCandidate } = require('../ComponentReleaseVerifier');
const { pollOnce } = require('../ComponentReleasePoller');
const Observation = require('../../models/ComponentReleaseObservation');

const candidate = {
  package: 'flexiwan-agent',
  device_release: '6.6.7',
  component_version: '6.6.7-1',
  architecture: 'amd64',
  sha256: '583d0d001371a80de4067b416b97160a976d4a826b12ca1c41c0ea7736eb095e',
  signing_fingerprint: '9C855899E18B3020823AFDF1B0664CC7C45B00BD',
  filename: 'pool/flexiwan-agent_6.6.7-1_amd64.deb',
  debUrl: 'https://deb.opensource-opennetworking.org/current/pool/flexiwan-agent_6.6.7-1_amd64.deb'
};
const key = JSON.stringify([candidate.package, candidate.component_version, candidate.sha256]);
const options = {
  verifierPath: '/trusted/verify_component.py',
  keyringPath: '/trusted/pinned-release-key.gpg',
  pythonPath: '/usr/bin/python3'
};
const firstVerifiedAt = new Date('2026-12-04T09:00:00Z');

let records;
let updateOne;
let findOne;

beforeEach(() => {
  jest.replaceProperty(process, 'env', { ...process.env });
  process.env.NODE_ENV = 'development';
  jest.useFakeTimers().setSystemTime(firstVerifiedAt);
  verifyCandidate.mockReset().mockResolvedValue(candidate);
  records = new Map();
  updateOne = jest.spyOn(Observation.collection, 'updateOne').mockImplementation(
    async ({ _id }, { $setOnInsert }) => {
      if (records.has(_id)) return { acknowledged: true, upsertedCount: 0 };
      records.set(_id, BSON.deserialize(BSON.serialize({ _id, ...$setOnInsert })));
      return { acknowledged: true, upsertedCount: 1 };
    }
  );
  findOne = jest.spyOn(Observation.collection, 'findOne').mockImplementation(
    async ({ _id }) => records.has(_id) ? { _id } : null
  );
});

afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

test('records the first discovery and its audit event in one insert', async () => {
  await expect(pollOnce(options)).resolves.toEqual({ key, discovered: true });

  expect(verifyCandidate).toHaveBeenCalledWith(options);
  expect(updateOne).toHaveBeenCalledTimes(1);
  expect(updateOne).toHaveBeenCalledWith(
    { _id: key },
    { $setOnInsert: expect.any(Object) },
    { upsert: true, runValidators: true }
  );
  expect(records.get(key)).toEqual({
    _id: key,
    ...candidate,
    verifiedAt: firstVerifiedAt,
    status: 'paused',
    audit: { event: 'discovered', at: firstVerifiedAt }
  });
});

test('verifies a repeat poll without changing the original observation', async () => {
  await pollOnce(options);
  const original = records.get(key);
  jest.setSystemTime(new Date('2026-12-04T09:05:00Z'));

  await expect(pollOnce(options)).resolves.toEqual({ key, discovered: false });
  expect(verifyCandidate).toHaveBeenCalledTimes(2);
  expect(records.size).toBe(1);
  expect(records.get(key)).toBe(original);
});

test('concurrent polls attempt the same atomic upsert and report one discovery', async () => {
  let completeVerification;
  verifyCandidate.mockReturnValue(new Promise(resolve => { completeVerification = resolve; }));
  const polls = Array.from({ length: 8 }, () => pollOnce(options));
  expect(verifyCandidate).toHaveBeenCalledTimes(8);
  expect(updateOne).not.toHaveBeenCalled();

  completeVerification(candidate);
  const results = await Promise.all(polls);

  expect(results.map(result => result.key)).toEqual(Array(8).fill(key));
  expect(results.filter(result => result.discovered)).toHaveLength(1);
  expect(updateOne).toHaveBeenCalledTimes(8);
  expect(records.size).toBe(1);
});

test('propagates verifier failure without writing an observation', async () => {
  const error = new Error('verification failed');
  verifyCandidate.mockRejectedValue(error);

  await expect(pollOnce(options)).rejects.toBe(error);
  expect(updateOne).not.toHaveBeenCalled();
});

test('confirms an exact _id duplicate and preserves the winning observation', async () => {
  await pollOnce(options);
  const original = records.get(key);
  jest.setSystemTime(new Date('2026-12-04T09:05:00Z'));
  updateOne.mockRejectedValueOnce(new MongoServerError({
    code: 11000, keyPattern: { _id: 1 }, keyValue: { _id: key }
  }));

  await expect(pollOnce(options)).resolves.toEqual({ key, discovered: false });
  expect(findOne).toHaveBeenCalledTimes(1);
  expect(findOne).toHaveBeenCalledWith({ _id: key }, expect.objectContaining({
    projection: { _id: 1 },
    readPreference: expect.objectContaining({ mode: 'primary' })
  }));
  expect(updateOne).toHaveBeenCalledTimes(2);
  expect(records.get(key)).toBe(original);
});

test.each([
  ['a different _id', { keyValue: { _id: 'another key' } }],
  ['another index', { keyPattern: { package: 1 }, keyValue: { package: candidate.package } }],
  ['a compound index', { keyPattern: { _id: 1, package: 1 } }],
  ['missing key metadata', { keyPattern: undefined, keyValue: undefined }],
  ['a different error code', { code: 123 }]
])('propagates an upsert error with %s without reading', async (_description, overrides) => {
  const error = new MongoServerError({
    code: 11000, keyPattern: { _id: 1 }, keyValue: { _id: key }, ...overrides
  });
  updateOne.mockRejectedValueOnce(error);

  await expect(pollOnce(options)).rejects.toBe(error);
  expect(findOne).not.toHaveBeenCalled();
});

test('propagates the exact duplicate error if the observation is absent', async () => {
  const error = new MongoServerError({
    code: 11000, keyPattern: { _id: 1 }, keyValue: { _id: key }
  });
  updateOne.mockRejectedValueOnce(error);

  await expect(pollOnce(options)).rejects.toBe(error);
  expect(findOne).toHaveBeenCalledTimes(1);
  expect(updateOne).toHaveBeenCalledTimes(1);
});

test('propagates errors from the confirming lookup', async () => {
  updateOne.mockRejectedValueOnce(new MongoServerError({
    code: 11000, keyPattern: { _id: 1 }, keyValue: { _id: key }
  }));
  const error = new Error('lookup failed');
  findOne.mockRejectedValueOnce(error);

  await expect(pollOnce(options)).rejects.toBe(error);
  expect(updateOne).toHaveBeenCalledTimes(1);
});

test('rejects an unacknowledged write without reading', async () => {
  updateOne.mockResolvedValueOnce({ acknowledged: false });

  await expect(pollOnce(options)).rejects.toThrow(
    'Component release observation write not acknowledged'
  );
  expect(findOne).not.toHaveBeenCalled();
});

test.each([
  ['null output', null],
  ['extra fields', { ...candidate, allowedDeviceUuids: [] }],
  ['missing filename', { ...candidate, filename: undefined }],
  ['absolute filename', { ...candidate, filename: '/pool/component.deb' }],
  ['directory traversal', { ...candidate, filename: 'pool/../component.deb' }],
  ['malformed hash', { ...candidate, sha256: 'invalid' }],
  ['malformed fingerprint', { ...candidate, signing_fingerprint: 'invalid' }]
])('rejects %s without writing', async (_description, output) => {
  verifyCandidate.mockResolvedValue(output);

  await expect(pollOnce(options)).rejects.toThrow('Invalid verified candidate');
  expect(updateOne).not.toHaveBeenCalled();
});

test('refuses invocation outside development and production before verifying', async () => {
  process.env.NODE_ENV = 'test';

  await expect(pollOnce(options)).rejects.toThrow('NODE_ENV=development or production');
  expect(verifyCandidate).not.toHaveBeenCalled();
  expect(updateOne).not.toHaveBeenCalled();
});

test('refuses production polling without explicit opt-in before verifying', async () => {
  process.env.NODE_ENV = 'production';
  delete process.env.COMPONENT_RELEASE_POLL_ENABLED;

  await expect(pollOnce(options)).rejects.toThrow('COMPONENT_RELEASE_POLL_ENABLED=true');
  expect(verifyCandidate).not.toHaveBeenCalled();
  expect(updateOne).not.toHaveBeenCalled();
});

test('allows production only with explicit opt-in', async () => {
  process.env.NODE_ENV = 'production';
  process.env.COMPONENT_RELEASE_POLL_ENABLED = 'true';
  updateOne.mockResolvedValue({ acknowledged: true, upsertedCount: 1 });

  await expect(pollOnce(options)).resolves.toEqual({ key, discovered: true });
  expect(verifyCandidate).toHaveBeenCalledWith(options);
});
