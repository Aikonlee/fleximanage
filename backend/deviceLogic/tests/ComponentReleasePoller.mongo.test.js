'use strict';

const mongoose = require('mongoose');

const testUri = 'mongodb://127.0.0.1:27982/hermes_component_poll_race?directConnection=true';
const collectionName = 'componentreleaseobservations';
const optedIn = process.env.COMPONENT_POLL_MONGO_TEST === '1';

if (process.env.COMPONENT_POLL_MONGO_TEST_URI !== undefined &&
    process.env.COMPONENT_POLL_MONGO_TEST_URI !== testUri) {
  throw new Error('COMPONENT_POLL_MONGO_TEST_URI must match the disposable Mongo endpoint');
}

let mockMainConnection;
jest.mock('../../mongoConns.js', () => () => ({
  getMainDB: () => mockMainConnection,
  getDeviceDB: () => { throw new Error('Expected the main DB connection'); }
}));
jest.mock('../ComponentReleaseVerifier', () => ({ verifyCandidate: jest.fn() }));

const candidate = {
  package: 'flexiwan-agent',
  device_release: '6.6.7',
  component_version: '6.6.7-1',
  architecture: 'amd64',
  sha256: 'a'.repeat(64),
  signing_fingerprint: 'B'.repeat(40),
  filename: 'pool/flexiwan-agent_6.6.7-1_amd64.deb',
  debUrl: 'https://deb.opensource-opennetworking.org/current/pool/flexiwan-agent_6.6.7-1_amd64.deb'
};
const key = JSON.stringify([candidate.package, candidate.component_version, candidate.sha256]);

const mongoTest = optedIn ? test : test.skip;
mongoTest('persists one discovery and audit event across 20 concurrent polls', async () => {
  const originalEnvironment = process.env.NODE_ENV;
  let collection;

  try {
    mockMainConnection = mongoose.createConnection(testUri, {
      autoCreate: false,
      autoIndex: false,
      serverSelectionTimeoutMS: 3000
    });
    await mockMainConnection.asPromise();

    const Observation = require('../../models/ComponentReleaseObservation');
    expect(Observation.db).toBe(mockMainConnection);
    expect(Observation.collection.name).toBe(collectionName);
    // A pre-existing collection fails setup before this test can write or drop it.
    collection = await mockMainConnection.db.createCollection(collectionName);

    const { pollOnce } = require('../ComponentReleasePoller');
    const { verifyCandidate } = require('../ComponentReleaseVerifier');
    process.env.NODE_ENV = 'development';

    let completeVerification;
    verifyCandidate.mockReturnValue(new Promise(resolve => { completeVerification = resolve; }));
    const polls = Array.from({ length: 20 }, () => pollOnce());
    completeVerification(candidate);

    // Drain all writes before teardown, including when one poll rejects.
    const outcomes = await Promise.allSettled(polls);
    const results = outcomes.map(outcome => {
      if (outcome.status === 'rejected') throw outcome.reason;
      return outcome.value;
    });
    expect(verifyCandidate).toHaveBeenCalledTimes(20);
    expect(results.filter(result => result.discovered)).toEqual([{ key, discovered: true }]);
    expect(results.filter(result => !result.discovered)).toEqual(
      Array(19).fill({ key, discovered: false })
    );

    const records = await collection.find().toArray();
    expect(records).toEqual([{
      _id: key,
      ...candidate,
      verifiedAt: expect.any(Date),
      status: 'paused',
      audit: { event: 'discovered', at: expect.any(Date) }
    }]);
    expect(records[0].audit.at).toEqual(records[0].verifiedAt);

    await expect(pollOnce()).resolves.toEqual({ key, discovered: false });
    expect(await collection.find().toArray()).toEqual(records);

    const verifierError = new Error('verification failed');
    verifyCandidate.mockRejectedValueOnce(verifierError);
    await expect(pollOnce()).rejects.toBe(verifierError);
    expect(await collection.find().toArray()).toEqual(records);
  } finally {
    if (originalEnvironment === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = originalEnvironment;

    try {
      if (collection) await collection.drop();
    } finally {
      if (mockMainConnection) await mockMainConnection.close();
    }
  }
}, 15000);
