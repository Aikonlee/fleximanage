/** @jest-environment node */
'use strict';

// Gated isolated loopback MongoDB integration test for Stage 1 legacy replay journal:
// - real unique index enforcement on (deploymentNamespace, kueJobId)
// - concurrent insert races (distinct owners and same owner)
// - lost-reply after real { w: 'majority', j: true } insert + no matching-owner replay grant
// - primary-majority read of retained tombstone + zero TTL indexes + no secret/body/error fields
//
// Skipped offline unless MONGO_LEGACY_REPLAY_JOURNAL_TEST_URL is explicitly set to an isolated
// non-default loopback scratch replica-set URI, e.g.:
//   MONGO_LEGACY_REPLAY_JOURNAL_TEST_URL=
//     mongodb://127.0.0.1:27098/flexi_legacy_journal_scratch?replicaSet=rs0
const testUrl = process.env.MONGO_LEGACY_REPLAY_JOURNAL_TEST_URL;
const { assertExplicitMongoTarget } = require('../broker/outboxRelay');

if (testUrl) {
  assertExplicitMongoTarget(testUrl, { requireIsolatedLoopback: true });
}

let connection;
let LegacyReplayJournal;
let ALLOWED_JOURNAL_DOCUMENT_FIELDS;
let LEGACY_REPLAY_JOURNAL_UNIQUE_INDEX_NAME;
let createLegacyReplayJournalModel;
let JOURNAL_OUTCOMES;
let acquireLegacyReplayPermit;
let readLegacyReplayTombstone;
let isAuthenticLocalPermit;

if (testUrl) {
  jest.doMock('../mongoConns', () => {
    const mongooseLib = require('mongoose');
    const isolated = mongooseLib.createConnection();
    return () => ({ getMainDB: () => isolated });
  });
  connection = require('../mongoConns')().getMainDB();
  ({
    ALLOWED_JOURNAL_DOCUMENT_FIELDS,
    LEGACY_REPLAY_JOURNAL_UNIQUE_INDEX_NAME,
    createLegacyReplayJournalModel
  } = require('../models/legacyReplayJournal'));
  LegacyReplayJournal = createLegacyReplayJournalModel(connection);
  ({
    JOURNAL_OUTCOMES,
    acquireLegacyReplayPermit,
    readLegacyReplayTombstone,
    isAuthenticLocalPermit
  } = require('../broker/legacyReplayJournal'));
}

const suite = testUrl ? describe : describe.skip;

suite('Legacy Replay Journal Stage 1 isolated loopback MongoDB integration', () => {
  beforeAll(async () => {
    await connection.openUri(testUrl, { serverSelectionTimeoutMS: 5000 });
    await connection.dropDatabase();
    // Explicit index creation in scratch test DB only (schema autoIndex is false).
    await LegacyReplayJournal.syncIndexes();
  });

  beforeEach(async () => {
    // Raw scratch collection cleanup (Model.deleteMany is intentionally forbidden).
    await LegacyReplayJournal.collection.deleteMany({});
  });

  afterAll(async () => {
    if (connection && connection.readyState === 1) {
      await connection.dropDatabase();
    }
    if (connection) {
      await connection.close();
    }
  });

  test(
    'creates unique (deploymentNamespace, kueJobId) index with zero TTL indexes on scratch DB',
    async () => {
      expect(LegacyReplayJournal.db).toBe(connection);
      const indexes = await LegacyReplayJournal.collection.indexes();
      const uniqueIdx = indexes.find(
        (idx) => idx.name === LEGACY_REPLAY_JOURNAL_UNIQUE_INDEX_NAME
      );
      expect(uniqueIdx).toBeTruthy();
      expect(uniqueIdx.unique).toBe(true);
      expect(uniqueIdx.key).toEqual({ deploymentNamespace: 1, kueJobId: 1 });

      for (const idx of indexes) {
        expect(idx.expireAfterSeconds).toBeUndefined();
      }
    }
  );

  test(
    'enforces real unique-index atomicity under concurrent distinct-owner and same-owner inserts',
    async () => {
      const distinctOwners = [
        'worker-race-1',
        'worker-race-2',
        'worker-race-3',
        'worker-race-4',
        'worker-race-5',
        'worker-race-6'
      ];
      const distinctResults = await Promise.all(
        distinctOwners.map((ownerId) =>
          acquireLegacyReplayPermit({
            store: LegacyReplayJournal,
            deploymentNamespace: 'isolated-ns:deviceq',
            kueJobId: '7001',
            ownerId
          })
        )
      );

      const distinctGranted = distinctResults.filter((r) => r.granted);
      const distinctDenied = distinctResults.filter((r) => !r.granted);
      expect(distinctGranted).toHaveLength(1);
      expect(distinctDenied).toHaveLength(5);
      expect(isAuthenticLocalPermit(distinctGranted[0].permit, {
        deploymentNamespace: 'isolated-ns:deviceq',
        kueJobId: '7001',
        ownerId: distinctGranted[0].permit.ownerId
      })).toBe(true);
      for (const denied of distinctDenied) {
        expect(denied.outcome).toBe(JOURNAL_OUTCOMES.DENIED_DUPLICATE);
        expect(denied.permit).toBeNull();
      }

      // Same-owner concurrent race on a separate jobId: at most one permit, no matching-owner grant
      const sameOwnerResults = await Promise.all([1, 2, 3, 4, 5].map(() =>
        acquireLegacyReplayPermit({
          store: LegacyReplayJournal,
          deploymentNamespace: 'isolated-ns:deviceq',
          kueJobId: '7002',
          ownerId: 'worker-same-concurrent'
        })
      ));
      expect(sameOwnerResults.filter((r) => r.granted)).toHaveLength(1);
      expect(sameOwnerResults.filter((r) => !r.granted)).toHaveLength(4);
      for (const denied of sameOwnerResults.filter((r) => !r.granted)) {
        expect(denied.outcome).toBe(JOURNAL_OUTCOMES.DENIED_DUPLICATE);
        expect(denied.permit).toBeNull();
      }

      // Sequential retry by winning owner MUST also deny (no matching-owner replay grant)
      const replayRetry = await acquireLegacyReplayPermit({
        store: LegacyReplayJournal,
        deploymentNamespace: 'isolated-ns:deviceq',
        kueJobId: '7001',
        ownerId: distinctGranted[0].permit.ownerId
      });
      expect(replayRetry.granted).toBe(false);
      expect(replayRetry.outcome).toBe(JOURNAL_OUTCOMES.DENIED_DUPLICATE);
      expect(replayRetry.permit).toBeNull();

      // Cross-namespace isolation allows the same kueJobId in another deployment namespace
      const otherNs = await acquireLegacyReplayPermit({
        store: LegacyReplayJournal,
        deploymentNamespace: 'other-ns:deviceq',
        kueJobId: '7001',
        ownerId: 'worker-other-ns'
      });
      expect(otherNs.granted).toBe(true);
      expect(await LegacyReplayJournal.collection.countDocuments({})).toBe(3);

      // Primary-majority read confirms retained tombstone matches winning owner
      const readBack = await readLegacyReplayTombstone({
        store: LegacyReplayJournal,
        deploymentNamespace: 'isolated-ns:deviceq',
        kueJobId: '7001'
      });
      expect(readBack.exists).toBe(true);
      expect(readBack.tombstone.ownerId).toBe(distinctGranted[0].permit.ownerId);
      expect(readBack.tombstone.status).toBe('claimed');
    }
  );

  test(
    'lost reply after real majority+j MongoDB insert fails closed as denied_unknown, retains ' +
    'tombstone, and denies subsequent same-owner and different-owner retries as duplicate',
    async () => {
      const origInsertOne = LegacyReplayJournal.collection.insertOne.bind(
        LegacyReplayJournal.collection
      );
      let capturedWriteConcern = null;

      const insertSpy = jest.spyOn(LegacyReplayJournal.collection, 'insertOne')
        .mockImplementationOnce(async (doc, opts) => {
          capturedWriteConcern = opts && opts.writeConcern ? { ...opts.writeConcern } : null;
          // Execute the REAL MongoDB insert with majority+j so the tombstone commits durably
          await origInsertOne(doc, opts);
          // Then simulate lost network reply after server commit
          const lostReplyErr = new Error('Simulated lost reply after real majority+j insert');
          lostReplyErr.name = 'MongoNetworkTimeoutError';
          throw lostReplyErr;
        });

      const firstAttempt = await acquireLegacyReplayPermit({
        store: LegacyReplayJournal,
        deploymentNamespace: 'isolated-ns:deviceq',
        kueJobId: '9001',
        ownerId: 'worker-lost-reply'
      });
      insertSpy.mockRestore();

      expect(capturedWriteConcern).toEqual({ w: 'majority', j: true });
      expect(firstAttempt).toEqual({
        granted: false,
        outcome: JOURNAL_OUTCOMES.DENIED_UNKNOWN,
        reason: 'write_outcome_unknown',
        ambiguous: true,
        retrySafe: false,
        permit: null,
        errorCode: 'NETWORK_TIMEOUT_ERROR'
      });

      // Primary-majority read confirms the tombstone is committed and retained
      const readBack = await readLegacyReplayTombstone({
        store: LegacyReplayJournal,
        deploymentNamespace: 'isolated-ns:deviceq',
        kueJobId: '9001'
      });
      expect(readBack.exists).toBe(true);
      expect(readBack.tombstone).toMatchObject({
        deploymentNamespace: 'isolated-ns:deviceq',
        kueJobId: '9001',
        ownerId: 'worker-lost-reply',
        status: 'claimed',
        schemaVersion: 1
      });

      // Same-owner retry MUST hit real MongoDB E11000 and deny (NO matching-owner replay grant)
      const sameOwnerRetry = await acquireLegacyReplayPermit({
        store: LegacyReplayJournal,
        deploymentNamespace: 'isolated-ns:deviceq',
        kueJobId: '9001',
        ownerId: 'worker-lost-reply'
      });
      expect(sameOwnerRetry).toEqual({
        granted: false,
        outcome: JOURNAL_OUTCOMES.DENIED_DUPLICATE,
        reason: 'duplicate_tombstone',
        ambiguous: false,
        retrySafe: false,
        permit: null
      });

      // Different-owner retry also denied as duplicate
      const otherOwnerRetry = await acquireLegacyReplayPermit({
        store: LegacyReplayJournal,
        deploymentNamespace: 'isolated-ns:deviceq',
        kueJobId: '9001',
        ownerId: 'worker-other-retry'
      });
      expect(otherOwnerRetry.granted).toBe(false);
      expect(otherOwnerRetry.outcome).toBe(JOURNAL_OUTCOMES.DENIED_DUPLICATE);
      expect(otherOwnerRetry.permit).toBeNull();

      // Raw BSON document has ONLY allowlisted metadata keys (no task bodies/keys/error text)
      const rawDoc = await LegacyReplayJournal.collection.findOne({
        deploymentNamespace: 'isolated-ns:deviceq',
        kueJobId: '9001'
      });
      expect(rawDoc).toBeTruthy();
      expect(Object.keys(rawDoc).sort()).toEqual([...ALLOWED_JOURNAL_DOCUMENT_FIELDS].sort());
      expect(await LegacyReplayJournal.collection.countDocuments({})).toBe(1);

      // Model insert-only hooks prevent mutation/deletion of retained tombstone
      await expect(LegacyReplayJournal.updateOne(
        { deploymentNamespace: 'isolated-ns:deviceq', kueJobId: '9001' },
        { $set: { ownerId: 'mutated' } }
      )).rejects.toMatchObject({ code: 'JOURNAL_INSERT_ONLY_FORBIDDEN' });
      await expect(LegacyReplayJournal.deleteOne({
        deploymentNamespace: 'isolated-ns:deviceq',
        kueJobId: '9001'
      })).rejects.toMatchObject({ code: 'JOURNAL_INSERT_ONLY_FORBIDDEN' });
      expect(await LegacyReplayJournal.collection.countDocuments({})).toBe(1);
    }
  );
});
