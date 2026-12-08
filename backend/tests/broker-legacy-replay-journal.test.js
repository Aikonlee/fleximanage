/** @jest-environment node */
'use strict';

const fs = require('fs');
const path = require('path');
const mongoose = require('mongoose');

// HARD GUARD: Offline tests MUST NEVER connect to default MongoDB.
const mockMongoConnsFactory = jest.fn(() => {
  throw new Error('Default mongoConns() MUST NOT be called in offline legacy replay journal tests');
});
jest.mock('../mongoConns', () => mockMongoConnsFactory);

const {
  LEGACY_REPLAY_JOURNAL_COLLECTION,
  LEGACY_REPLAY_JOURNAL_STATE_CLAIMED,
  LEGACY_REPLAY_JOURNAL_SCHEMA_VERSION,
  LEGACY_REPLAY_JOURNAL_UNIQUE_INDEX_NAME,
  JOURNAL_WRITE_CONCERN,
  JOURNAL_READ_PREFERENCE,
  JOURNAL_READ_CONCERN,
  ALLOWED_JOURNAL_DOCUMENT_FIELDS,
  legacyReplayJournalSchema,
  createLegacyReplayJournalModel
} = require('../models/legacyReplayJournal');

const {
  JOURNAL_OUTCOMES,
  LegacyReplayJournalError,
  normalizeDeploymentNamespace,
  normalizeKueJobId,
  normalizeOwnerId,
  acquireLegacyReplayPermit,
  readLegacyReplayTombstone,
  isAuthenticLocalPermit
} = require('../broker/legacyReplayJournal');

const { assertExplicitMongoTarget } = require('../broker/outboxRelay');

function makeDuplicateKeyError (key) {
  const err = new Error(`E11000 duplicate key error dup key: ${key}`);
  err.name = 'MongoServerError';
  err.code = 11000;
  return err;
}

/**
 * Deterministic in-memory mock store enforcing unique (deploymentNamespace, kueJobId),
 * recording writeConcern and read preference/concern options, and supporting injected
 * concurrency barriers and lost-reply / outage fault simulation.
 */
function createInMemoryJournalStore ({
  beforeInsertCommit = null,
  afterInsertCommit = null,
  onFindOne = null
} = {}) {
  const rowsByKey = new Map();
  const recordedCreates = [];
  const recordedReads = [];

  const store = {
    rowsByKey,
    recordedCreates,
    recordedReads,

    async create (docs, options) {
      recordedCreates.push({ docs, options });
      if (!Array.isArray(docs) || docs.length !== 1) {
        throw new Error('Mock store expects create([doc], options)');
      }
      const doc = docs[0];
      const key = `${doc.deploymentNamespace}::${doc.kueJobId}`;

      if (typeof beforeInsertCommit === 'function') {
        await beforeInsertCommit({ doc, options, key, rowsByKey });
      }

      if (rowsByKey.has(key)) {
        throw makeDuplicateKeyError(key);
      }

      const stored = {
        _id: new mongoose.Types.ObjectId(),
        ...doc,
        createdAt: doc.createdAt instanceof Date ? new Date(doc.createdAt.getTime()) : doc.createdAt
      };
      rowsByKey.set(key, stored);

      if (typeof afterInsertCommit === 'function') {
        await afterInsertCommit({ doc: stored, options, key, rowsByKey });
      }

      return [{ ...stored }];
    },

    findOne (filter) {
      const readRecord = {
        filter: { ...filter },
        readPref: null,
        readConcern: null,
        leanCalled: false
      };
      recordedReads.push(readRecord);

      const query = {
        read (pref) {
          readRecord.readPref = pref;
          return query;
        },
        readConcern (level) {
          readRecord.readConcern = level;
          return query;
        },
        lean () {
          readRecord.leanCalled = true;
          return executeRead();
        },
        then (resolve, reject) {
          return executeRead().then(resolve, reject);
        }
      };

      const executeRead = async () => {
        if (typeof onFindOne === 'function') {
          return onFindOne({ filter, readRecord, rowsByKey });
        }
        const key = `${filter.deploymentNamespace}::${filter.kueJobId}`;
        const hit = rowsByKey.get(key);
        return hit ? { ...hit } : null;
      };

      return query;
    }
  };

  return store;
}

describe('Legacy Replay Journal Stage 1 (offline deterministic)', () => {
  beforeEach(() => {
    mockMongoConnsFactory.mockClear();
  });

  describe('Stage 1 & Stage 2 safety boundaries: no default Mongo, flags OFF, no auto-migration, ' +
    'explicitly gated broker wiring', () => {
    test('importing model and store NEVER invokes mongoConns or default MongoDB', () => {
      expect(mockMongoConnsFactory).not.toHaveBeenCalled();
    });

    test('default broker feature flags remain OFF in real configs.js', () => {
      let flagValues = null;
      jest.isolateModules(() => {
        const savedFence = process.env.BROKER_PRE_DISPATCH_FENCE_ENABLED;
        const savedRelay = process.env.BROKER_OUTBOX_RELAY_ENABLED;
        const savedCutover = process.env.BROKER_CUTOVER_GUARD_ENABLED;
        const savedReplayJournal = process.env.BROKER_LEGACY_REPLAY_JOURNAL_ENABLED;
        delete process.env.BROKER_PRE_DISPATCH_FENCE_ENABLED;
        delete process.env.BROKER_OUTBOX_RELAY_ENABLED;
        delete process.env.BROKER_CUTOVER_GUARD_ENABLED;
        delete process.env.BROKER_LEGACY_REPLAY_JOURNAL_ENABLED;
        const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
        try {
          const realConfigs = require('../configs')('testing');
          flagValues = {
            brokerPreDispatchFenceEnabled:
              realConfigs.get('brokerPreDispatchFenceEnabled', 'boolean'),
            brokerOutboxRelayEnabled:
              realConfigs.get('brokerOutboxRelayEnabled', 'boolean'),
            brokerCutoverGuardEnabled:
              realConfigs.get('brokerCutoverGuardEnabled', 'boolean'),
            brokerLegacyReplayJournalEnabled:
              realConfigs.get('brokerLegacyReplayJournalEnabled', 'boolean')
          };
        } finally {
          logSpy.mockRestore();
          if (savedFence !== undefined) {
            process.env.BROKER_PRE_DISPATCH_FENCE_ENABLED = savedFence;
          }
          if (savedRelay !== undefined) {
            process.env.BROKER_OUTBOX_RELAY_ENABLED = savedRelay;
          }
          if (savedCutover !== undefined) {
            process.env.BROKER_CUTOVER_GUARD_ENABLED = savedCutover;
          }
          if (savedReplayJournal !== undefined) {
            process.env.BROKER_LEGACY_REPLAY_JOURNAL_ENABLED = savedReplayJournal;
          }
        }
      });

      expect(flagValues).toEqual({
        brokerPreDispatchFenceEnabled: false,
        brokerOutboxRelayEnabled: false,
        brokerCutoverGuardEnabled: false,
        brokerLegacyReplayJournalEnabled: false
      });
    });

    test(
      'broker.js Stage 2 journal wiring is flag-gated, verifies unique index, and never ' +
      'auto-creates or deletes tombstones',
      () => {
        const brokerSrc = fs.readFileSync(
          path.join(__dirname, '..', 'broker', 'broker.js'),
          'utf8'
        );
        expect(brokerSrc).toMatch(/isLegacyReplayJournalFlagEnabled/);
        expect(brokerSrc).toMatch(/verifyLegacyReplayJournalUniqueIndex/);
        expect(brokerSrc).toMatch(/readLegacyReplayTombstone/);
        expect(brokerSrc).toMatch(/acquireLegacyReplayPermit/);
        expect(brokerSrc).toMatch(/isAuthenticLocalPermit/);
        expect(brokerSrc).not.toMatch(/syncIndexes|createIndex|ensureIndexes/i);
        expect(brokerSrc).not.toMatch(/deleteOne|deleteMany|updateOne|updateMany/i);
      });

    test('schema enforces majority+j writeConcern, primary+majority read, unique key, ' +
      'strict throw, autoIndex=false, autoCreate=false, and NO TTL', () => {
      expect(legacyReplayJournalSchema.get('collection')).toBe(LEGACY_REPLAY_JOURNAL_COLLECTION);
      expect(legacyReplayJournalSchema.get('versionKey')).toBe(false);
      expect(legacyReplayJournalSchema.get('strict')).toBe('throw');
      expect(legacyReplayJournalSchema.get('autoIndex')).toBe(false);
      expect(legacyReplayJournalSchema.get('autoCreate')).toBe(false);
      expect(legacyReplayJournalSchema.get('writeConcern')).toEqual({ w: 'majority', j: true });
      expect(legacyReplayJournalSchema.get('read')).toBe('primary');
      expect(legacyReplayJournalSchema.get('readConcern')).toEqual({ level: 'majority' });

      const indexes = legacyReplayJournalSchema.indexes();
      expect(indexes).toHaveLength(1);
      expect(indexes[0][0]).toEqual({ deploymentNamespace: 1, kueJobId: 1 });
      expect(indexes[0][1]).toMatchObject({
        unique: true,
        name: LEGACY_REPLAY_JOURNAL_UNIQUE_INDEX_NAME
      });
      // SECURITY INVARIANT: Zero TTL indexes anywhere on schema
      for (const [, idxOpts] of indexes) {
        expect(idxOpts.expireAfterSeconds).toBeUndefined();
      }
      legacyReplayJournalSchema.eachPath((pathname, schemaType) => {
        expect(schemaType.options && schemaType.options.expires).toBeUndefined();
        if (pathname !== '_id') {
          expect(ALLOWED_JOURNAL_DOCUMENT_FIELDS).toContain(pathname);
          expect(schemaType.options.immutable).toBe(true);
        }
      });
    });

    test('assertExplicitMongoTarget rejects default ports, live DBs, and remote hosts', () => {
      expect(() => assertExplicitMongoTarget(
        'mongodb://127.0.0.1:27017/flexi_journal_scratch',
        { requireIsolatedLoopback: true }
      )).toThrow(/default port 27017/i);
      expect(() => assertExplicitMongoTarget(
        'mongodb://127.0.0.1:27018/flexi_journal_scratch',
        { requireIsolatedLoopback: true }
      )).toThrow(/default port 27018/i);
      expect(() => assertExplicitMongoTarget(
        'mongodb://127.0.0.1:27019/flexi_journal_scratch',
        { requireIsolatedLoopback: true }
      )).toThrow(/default port 27019/i);
      expect(() => assertExplicitMongoTarget(
        'mongodb://127.0.0.1:27098/flexiwan',
        { requireIsolatedLoopback: true }
      )).toThrow(/protected database/i);
      expect(() => assertExplicitMongoTarget(
        'mongodb://10.0.0.5:27098/flexi_journal_scratch',
        { requireIsolatedLoopback: true }
      )).toThrow(/non-loopback/i);
      expect(() => assertExplicitMongoTarget(
        'mongodb://127.0.0.1:27098/flexi_legacy_journal_scratch?replicaSet=rs0',
        { requireIsolatedLoopback: true }
      )).not.toThrow();
    });
  });

  describe('Confirmed insert permit & no matching-owner replay grant', () => {
    test('confirmed insert with majority+j grants caller-owned local permit and retains tombstone',
      async () => {
        const store = createInMemoryJournalStore();
        const t0 = new Date('2026-12-08T04:00:00.000Z');

        const decision = await acquireLegacyReplayPermit({
          store,
          deploymentNamespace: 'prod-us-east:deviceq',
          kueJobId: '42',
          ownerId: 'broker-worker-1',
          now: t0
        });

        expect(decision.granted).toBe(true);
        expect(decision.outcome).toBe(JOURNAL_OUTCOMES.GRANTED);
        expect(decision.reason).toBe('confirmed_insert');
        expect(decision.ambiguous).toBe(false);
        expect(decision.retrySafe).toBe(false);
        expect(Object.isFrozen(decision)).toBe(true);
        expect(Object.isFrozen(decision.permit)).toBe(true);
        expect(decision.permit).toMatchObject({
          deploymentNamespace: 'prod-us-east:deviceq',
          kueJobId: '42',
          ownerId: 'broker-worker-1',
          localOnly: true
        });
        expect(typeof decision.permit.permitId).toBe('string');
        expect(decision.permit.permitId.length).toBeGreaterThanOrEqual(16);

        // Verify exact majority+j writeConcern was passed on create
        expect(store.recordedCreates).toHaveLength(1);
        expect(store.recordedCreates[0].options).toEqual({
          writeConcern: { w: JOURNAL_WRITE_CONCERN.w, j: JOURNAL_WRITE_CONCERN.j }
        });

        // Authentic local permit checks
        expect(isAuthenticLocalPermit(decision.permit, {
          deploymentNamespace: 'prod-us-east:deviceq',
          kueJobId: '42',
          ownerId: 'broker-worker-1'
        })).toBe(true);
        expect(isAuthenticLocalPermit(decision.permit, {
          deploymentNamespace: 'prod-us-east:deviceq',
          kueJobId: 42,
          ownerId: 'broker-worker-1'
        })).toBe(true);
        // Forged clone or mismatched owner/key MUST be rejected
        expect(isAuthenticLocalPermit({ ...decision.permit }, {
          deploymentNamespace: 'prod-us-east:deviceq',
          kueJobId: '42',
          ownerId: 'broker-worker-1'
        })).toBe(false);
        expect(isAuthenticLocalPermit(decision.permit, {
          deploymentNamespace: 'prod-us-east:deviceq',
          kueJobId: '42',
          ownerId: 'broker-worker-2'
        })).toBe(false);
        expect(isAuthenticLocalPermit(decision.permit, {
          deploymentNamespace: 'other-ns:deviceq',
          kueJobId: '42',
          ownerId: 'broker-worker-1'
        })).toBe(false);
        expect(isAuthenticLocalPermit(null, {
          deploymentNamespace: 'prod-us-east:deviceq',
          kueJobId: '42',
          ownerId: 'broker-worker-1'
        })).toBe(false);

        // Primary-majority read observes retained tombstone
        const readBack = await readLegacyReplayTombstone({
          store,
          deploymentNamespace: 'prod-us-east:deviceq',
          kueJobId: '42'
        });
        expect(readBack.exists).toBe(true);
        expect(readBack.tombstone).toEqual({
          deploymentNamespace: 'prod-us-east:deviceq',
          kueJobId: '42',
          ownerId: 'broker-worker-1',
          status: LEGACY_REPLAY_JOURNAL_STATE_CLAIMED,
          schemaVersion: LEGACY_REPLAY_JOURNAL_SCHEMA_VERSION,
          createdAt: t0
        });
        expect(store.recordedReads).toHaveLength(1);
        expect(store.recordedReads[0].readPref).toBe(JOURNAL_READ_PREFERENCE);
        expect(store.recordedReads[0].readConcern).toBe(JOURNAL_READ_CONCERN.level);
        expect(store.recordedReads[0].leanCalled).toBe(true);
        expect(mockMongoConnsFactory).not.toHaveBeenCalled();
      });

    test('NO matching-owner replay grant: same ownerId retrying same jobId is denied', async () => {
      const store = createInMemoryJournalStore();
      const first = await acquireLegacyReplayPermit({
        store,
        deploymentNamespace: 'prod:deviceq',
        kueJobId: '101',
        ownerId: 'worker-same-owner'
      });
      expect(first.granted).toBe(true);

      // Exact same ownerId retries -> MUST deny (duplicate), NEVER re-grant
      const second = await acquireLegacyReplayPermit({
        store,
        deploymentNamespace: 'prod:deviceq',
        kueJobId: '101',
        ownerId: 'worker-same-owner'
      });
      expect(second).toEqual({
        granted: false,
        outcome: JOURNAL_OUTCOMES.DENIED_DUPLICATE,
        reason: 'duplicate_tombstone',
        ambiguous: false,
        retrySafe: false,
        permit: null
      });

      // Numeric form 101 collides with canonical string '101'
      const third = await acquireLegacyReplayPermit({
        store,
        deploymentNamespace: 'prod:deviceq',
        kueJobId: 101,
        ownerId: 'worker-other-owner'
      });
      expect(third.granted).toBe(false);
      expect(third.outcome).toBe(JOURNAL_OUTCOMES.DENIED_DUPLICATE);
      expect(third.permit).toBeNull();
      expect(store.rowsByKey.size).toBe(1);
    });

    test('deploymentNamespace scopes uniqueness so distinct deployments do not collide',
      async () => {
        const store = createInMemoryJournalStore();
        const nsA = await acquireLegacyReplayPermit({
          store,
          deploymentNamespace: 'cluster-a:deviceq',
          kueJobId: '77',
          ownerId: 'worker-a'
        });
        const nsB = await acquireLegacyReplayPermit({
          store,
          deploymentNamespace: 'cluster-b:deviceq',
          kueJobId: '77',
          ownerId: 'worker-b'
        });

        expect(nsA.granted).toBe(true);
        expect(nsB.granted).toBe(true);
        expect(nsA.permit.permitId).not.toBe(nsB.permit.permitId);
        expect(store.rowsByKey.size).toBe(2);
      });
  });

  describe('Create race (concurrent contenders)', () => {
    test('concurrent distinct-owner create race grants exactly one permit and denies all others',
      async () => {
        let arrived = 0;
        let releaseAll;
        const barrier = new Promise((resolve) => {
          releaseAll = resolve;
        });
        const store = createInMemoryJournalStore({
          async beforeInsertCommit () {
            arrived += 1;
            if (arrived === 5) {
              releaseAll();
            }
            await barrier;
          }
        });

        const owners = ['worker-1', 'worker-2', 'worker-3', 'worker-4', 'worker-5'];
        const results = await Promise.all(
          owners.map((ownerId) =>
            acquireLegacyReplayPermit({
              store,
              deploymentNamespace: 'prod:deviceq',
              kueJobId: '500',
              ownerId
            })
          )
        );

        const granted = results.filter((r) => r.granted);
        const denied = results.filter((r) => !r.granted);
        expect(granted).toHaveLength(1);
        expect(denied).toHaveLength(4);
        expect(isAuthenticLocalPermit(granted[0].permit, {
          deploymentNamespace: 'prod:deviceq',
          kueJobId: '500',
          ownerId: granted[0].permit.ownerId
        })).toBe(true);
        for (const d of denied) {
          expect(d.outcome).toBe(JOURNAL_OUTCOMES.DENIED_DUPLICATE);
          expect(d.permit).toBeNull();
        }
        expect(store.rowsByKey.size).toBe(1);

        const persisted = await readLegacyReplayTombstone({
          store,
          deploymentNamespace: 'prod:deviceq',
          kueJobId: '500'
        });
        expect(persisted.exists).toBe(true);
        expect(persisted.tombstone.ownerId).toBe(granted[0].permit.ownerId);
      });

    test('concurrent same-owner create race grants at most one permit (no matching-owner replay)',
      async () => {
        let arrived = 0;
        let releaseAll;
        const barrier = new Promise((resolve) => {
          releaseAll = resolve;
        });
        const store = createInMemoryJournalStore({
          async beforeInsertCommit () {
            arrived += 1;
            if (arrived === 4) {
              releaseAll();
            }
            await barrier;
          }
        });

        const results = await Promise.all([1, 2, 3, 4].map(() =>
          acquireLegacyReplayPermit({
            store,
            deploymentNamespace: 'prod:deviceq',
            kueJobId: '501',
            ownerId: 'worker-same-racer'
          })
        ));

        expect(results.filter((r) => r.granted)).toHaveLength(1);
        const denied = results.filter((r) => !r.granted);
        expect(denied).toHaveLength(3);
        for (const d of denied) {
          expect(d.outcome).toBe(JOURNAL_OUTCOMES.DENIED_DUPLICATE);
          expect(d.permit).toBeNull();
        }
      });
  });

  describe('Write and read outage fail closed & lost-reply semantics', () => {
    test('lost reply AFTER commit fails closed as denied_unknown, retains tombstone, and ' +
      'subsequent same-owner retry is denied_duplicate (no matching-owner replay grant)',
    async () => {
      let dropReplyOnce = true;
      const store = createInMemoryJournalStore({
        async afterInsertCommit () {
          if (dropReplyOnce) {
            dropReplyOnce = false;
            const err = new Error(
              'socket timeout on mongodb://user:SECRET_PASS_123@primary:27017/flexiwan'
            );
            err.name = 'MongoNetworkTimeoutError';
            throw err;
          }
        }
      });

      const first = await acquireLegacyReplayPermit({
        store,
        deploymentNamespace: 'prod:deviceq',
        kueJobId: '9001',
        ownerId: 'worker-lost-reply'
      });

      expect(first).toEqual({
        granted: false,
        outcome: JOURNAL_OUTCOMES.DENIED_UNKNOWN,
        reason: 'write_outcome_unknown',
        ambiguous: true,
        retrySafe: false,
        permit: null,
        errorCode: 'NETWORK_TIMEOUT_ERROR'
      });
      // Raw DB error text / secret MUST NOT leak into returned decision
      expect(JSON.stringify(first)).not.toContain('SECRET_PASS_123');

      // Primary-majority read confirms tombstone was committed and retained
      const readBack = await readLegacyReplayTombstone({
        store,
        deploymentNamespace: 'prod:deviceq',
        kueJobId: '9001'
      });
      expect(readBack.exists).toBe(true);
      expect(readBack.tombstone.ownerId).toBe('worker-lost-reply');
      expect(readBack.tombstone.status).toBe('claimed');

      // Same-owner retry MUST deny as duplicate (NO matching-owner replay grant!)
      const retrySameOwner = await acquireLegacyReplayPermit({
        store,
        deploymentNamespace: 'prod:deviceq',
        kueJobId: '9001',
        ownerId: 'worker-lost-reply'
      });
      expect(retrySameOwner).toEqual({
        granted: false,
        outcome: JOURNAL_OUTCOMES.DENIED_DUPLICATE,
        reason: 'duplicate_tombstone',
        ambiguous: false,
        retrySafe: false,
        permit: null
      });
    });

    test.each([
      ['MongoWriteConcernError', { name: 'MongoWriteConcernError', code: 64 },
        'WRITE_CONCERN_ERROR'],
      ['MongoNetworkError', { name: 'MongoNetworkError', code: 'ECONNRESET' },
        'NETWORK_ERROR'],
      ['MongoServerSelectionError', { name: 'MongoServerSelectionError' },
        'SERVER_SELECTION_ERROR'],
      ['MongoNotPrimaryError', { name: 'MongoNotPrimaryError', code: 10107 },
        'SERVER_SELECTION_ERROR'],
      ['generic Error', { name: 'Error' }, 'WRITE_OUTCOME_UNKNOWN']
    ])('write outage (%s) fails closed as denied_unknown without granting permit',
      async (_label, errProps, expectedCode) => {
        const store = {
          async create () {
            const err = new Error('raw-secret-psk=deadbeef0123456789abcdef01234567');
            Object.assign(err, errProps);
            throw err;
          }
        };

        const res = await acquireLegacyReplayPermit({
          store,
          deploymentNamespace: 'prod:deviceq',
          kueJobId: '88',
          ownerId: 'worker-outage'
        });

        expect(res).toEqual({
          granted: false,
          outcome: JOURNAL_OUTCOMES.DENIED_UNKNOWN,
          reason: 'write_outcome_unknown',
          ambiguous: true,
          retrySafe: false,
          permit: null,
          errorCode: expectedCode
        });
        expect(JSON.stringify(res)).not.toContain('deadbeef');
      });

    test('unconfirmed or mismatched create response fails closed as denied_unknown', async () => {
      const badResponses = [
        null,
        undefined,
        [],
        [null],
        [{ deploymentNamespace: 'prod:deviceq', kueJobId: '999', ownerId: 'worker-1' }],
        [{
          deploymentNamespace: 'prod:deviceq',
          kueJobId: '88',
          ownerId: 'other-owner',
          status: 'claimed',
          schemaVersion: 1,
          createdAt: new Date()
        }],
        [{
          deploymentNamespace: 'prod:deviceq',
          kueJobId: '88',
          ownerId: 'worker-1',
          status: 'claimed',
          schemaVersion: 1,
          createdAt: new Date(),
          taskBody: 'unexpected-secret-body'
        }]
      ];

      for (const bad of badResponses) {
        const store = {
          async create () {
            return bad;
          }
        };
        const res = await acquireLegacyReplayPermit({
          store,
          deploymentNamespace: 'prod:deviceq',
          kueJobId: '88',
          ownerId: 'worker-1'
        });
        expect(res).toEqual({
          granted: false,
          outcome: JOURNAL_OUTCOMES.DENIED_UNKNOWN,
          reason: 'unconfirmed_insert_response',
          ambiguous: true,
          retrySafe: false,
          permit: null,
          errorCode: 'UNCONFIRMED_INSERT'
        });
      }
    });

    test('unavailable or null store fails closed without touching default mongoConns', async () => {
      await expect(acquireLegacyReplayPermit({
        store: null,
        deploymentNamespace: 'prod:deviceq',
        kueJobId: '10',
        ownerId: 'worker-1'
      })).rejects.toMatchObject({
        code: 'JOURNAL_STORE_UNAVAILABLE',
        status: 503,
        granted: false,
        permit: null
      });

      await expect(readLegacyReplayTombstone({
        store: null,
        deploymentNamespace: 'prod:deviceq',
        kueJobId: '10'
      })).rejects.toMatchObject({
        code: 'JOURNAL_STORE_UNAVAILABLE',
        status: 503
      });

      expect(mockMongoConnsFactory).not.toHaveBeenCalled();
    });

    test('read outage fails closed with JOURNAL_READ_FAILED and never echoes raw DB error text',
      async () => {
        const store = createInMemoryJournalStore({
          async onFindOne () {
            const err = new Error(
              'not primary on mongodb://admin:TOP_SECRET_CRED@node2:27018/flexiwan'
            );
            err.name = 'MongoNotPrimaryError';
            err.code = 10107;
            throw err;
          }
        });

        let caught = null;
        try {
          await readLegacyReplayTombstone({
            store,
            deploymentNamespace: 'prod:deviceq',
            kueJobId: '42'
          });
        } catch (err) {
          caught = err;
        }

        expect(caught).toBeInstanceOf(LegacyReplayJournalError);
        expect(caught.code).toBe('JOURNAL_READ_FAILED');
        expect(caught.status).toBe(503);
        expect(caught.causeCode).toBe('NOT_PRIMARY_OR_UNAVAILABLE');
        expect(caught.message).not.toContain('TOP_SECRET_CRED');
      });

    test('read fails closed if store query lacks primary read preference or majority readConcern',
      async () => {
        const downgradeStore = {
          findOne () {
            return Promise.resolve(null);
          }
        };

        await expect(readLegacyReplayTombstone({
          store: downgradeStore,
          deploymentNamespace: 'prod:deviceq',
          kueJobId: '42'
        })).rejects.toMatchObject({
          code: 'JOURNAL_READ_CONCERN_UNSUPPORTED',
          status: 503
        });
      });

    test('read fails closed with JOURNAL_RECORD_CORRUPT if stored doc contains extra/secret field',
      async () => {
        const store = createInMemoryJournalStore({
          async onFindOne () {
            return {
              deploymentNamespace: 'prod:deviceq',
              kueJobId: '42',
              ownerId: 'worker-1',
              status: 'claimed',
              schemaVersion: 1,
              createdAt: new Date(),
              errorText: 'leaked-error-text'
            };
          }
        });

        await expect(readLegacyReplayTombstone({
          store,
          deploymentNamespace: 'prod:deviceq',
          kueJobId: '42'
        })).rejects.toMatchObject({
          code: 'JOURNAL_RECORD_CORRUPT',
          status: 503
        });
      });
  });

  describe('Blank and malformed IDs fail closed before touching store', () => {
    const badNamespaces = [
      '',
      '   ',
      '\t\n',
      null,
      undefined,
      123,
      {},
      [],
      ' prod:deviceq',
      'prod:deviceq ',
      'prod deviceq',
      'prod\ndeviceq',
      'prod\0deviceq',
      '$ne',
      'prod..deviceq',
      '-leading-dash',
      'z'.repeat(129)
    ];

    const badJobIds = [
      '',
      '   ',
      '\t',
      null,
      undefined,
      0,
      '0',
      -1,
      '-1',
      1.5,
      '1.5',
      NaN,
      Infinity,
      -Infinity,
      '0042',
      ' 42',
      '42 ',
      '42\n',
      '42\0',
      'abc',
      'job-42',
      '$gt',
      {},
      [],
      true,
      false,
      '1'.repeat(21)
    ];

    const badOwners = [
      '',
      '   ',
      null,
      undefined,
      42,
      {},
      ' worker-1',
      'worker-1 ',
      'worker 1',
      'worker\n1',
      '$ne',
      'worker..1',
      'w'.repeat(129)
    ];

    test('rejects blank/malformed deploymentNamespace with zero DB calls', async () => {
      const store = createInMemoryJournalStore();
      for (const bad of badNamespaces) {
        expect(() => normalizeDeploymentNamespace(bad)).toThrow(LegacyReplayJournalError);
        await expect(acquireLegacyReplayPermit({
          store,
          deploymentNamespace: bad,
          kueJobId: '42',
          ownerId: 'worker-1'
        })).rejects.toMatchObject({ code: 'INVALID_DEPLOYMENT_NAMESPACE', status: 400 });
        await expect(readLegacyReplayTombstone({
          store,
          deploymentNamespace: bad,
          kueJobId: '42'
        })).rejects.toMatchObject({ code: 'INVALID_DEPLOYMENT_NAMESPACE', status: 400 });
      }
      expect(store.recordedCreates).toHaveLength(0);
      expect(store.recordedReads).toHaveLength(0);
    });

    test('rejects blank/malformed kueJobId with zero DB calls', async () => {
      const store = createInMemoryJournalStore();
      for (const bad of badJobIds) {
        expect(() => normalizeKueJobId(bad)).toThrow(LegacyReplayJournalError);
        await expect(acquireLegacyReplayPermit({
          store,
          deploymentNamespace: 'prod:deviceq',
          kueJobId: bad,
          ownerId: 'worker-1'
        })).rejects.toMatchObject({ code: 'INVALID_KUE_JOB_ID', status: 400 });
        await expect(readLegacyReplayTombstone({
          store,
          deploymentNamespace: 'prod:deviceq',
          kueJobId: bad
        })).rejects.toMatchObject({ code: 'INVALID_KUE_JOB_ID', status: 400 });
      }
      expect(store.recordedCreates).toHaveLength(0);
      expect(store.recordedReads).toHaveLength(0);
    });

    test('rejects blank/malformed ownerId and invalid timestamps/options with zero DB calls',
      async () => {
        const store = createInMemoryJournalStore();
        for (const bad of badOwners) {
          expect(() => normalizeOwnerId(bad)).toThrow(LegacyReplayJournalError);
          await expect(acquireLegacyReplayPermit({
            store,
            deploymentNamespace: 'prod:deviceq',
            kueJobId: '42',
            ownerId: bad
          })).rejects.toMatchObject({ code: 'INVALID_OWNER_ID', status: 400 });
        }

        await expect(acquireLegacyReplayPermit({
          store,
          deploymentNamespace: 'prod:deviceq',
          kueJobId: '42',
          ownerId: 'worker-1',
          now: new Date('invalid')
        })).rejects.toMatchObject({ code: 'INVALID_TIMESTAMP', status: 400 });

        await expect(acquireLegacyReplayPermit(null))
          .rejects.toMatchObject({ code: 'INVALID_JOURNAL_OPTIONS', status: 400 });
        await expect(acquireLegacyReplayPermit([]))
          .rejects.toMatchObject({ code: 'INVALID_JOURNAL_OPTIONS', status: 400 });

        expect(store.recordedCreates).toHaveLength(0);
      });
  });

  describe('Retained tombstone & insert-only enforcement', () => {
    test('store API exports NO delete, update, release, clear, or TTL functions', () => {
      const api = require('../broker/legacyReplayJournal');
      const exportNames = Object.keys(api);
      for (const name of exportNames) {
        expect(name).not.toMatch(/(delete|remove|drop|clear|release|update|replace|ttl|expire)/i);
      }
    });

    test('Mongoose model blocks update/replace/delete/non-new save to preserve tombstones',
      async () => {
        const offlineConn = mongoose.createConnection();
        const OfflineModel = createLegacyReplayJournalModel(offlineConn);

        await expect(OfflineModel.updateOne(
          { deploymentNamespace: 'prod:deviceq', kueJobId: '1' },
          { $set: { ownerId: 'attacker' } }
        )).rejects.toMatchObject({ code: 'JOURNAL_INSERT_ONLY_FORBIDDEN' });
        await expect(OfflineModel.updateMany({}, { $set: { ownerId: 'attacker' } }))
          .rejects.toMatchObject({ code: 'JOURNAL_INSERT_ONLY_FORBIDDEN' });
        await expect(OfflineModel.findOneAndUpdate(
          { kueJobId: '1' },
          { $set: { ownerId: 'attacker' } }
        )).rejects.toMatchObject({ code: 'JOURNAL_INSERT_ONLY_FORBIDDEN' });
        await expect(OfflineModel.replaceOne(
          { kueJobId: '1' },
          { deploymentNamespace: 'prod:deviceq', kueJobId: '1', ownerId: 'attacker' }
        )).rejects.toMatchObject({ code: 'JOURNAL_INSERT_ONLY_FORBIDDEN' });
        await expect(OfflineModel.findOneAndReplace(
          { kueJobId: '1' },
          { deploymentNamespace: 'prod:deviceq', kueJobId: '1', ownerId: 'attacker' }
        )).rejects.toMatchObject({ code: 'JOURNAL_INSERT_ONLY_FORBIDDEN' });
        await expect(OfflineModel.deleteOne({ kueJobId: '1' }))
          .rejects.toMatchObject({ code: 'JOURNAL_INSERT_ONLY_FORBIDDEN' });
        await expect(OfflineModel.deleteMany({}))
          .rejects.toMatchObject({ code: 'JOURNAL_INSERT_ONLY_FORBIDDEN' });
        await expect(OfflineModel.findOneAndDelete({ kueJobId: '1' }))
          .rejects.toMatchObject({ code: 'JOURNAL_INSERT_ONLY_FORBIDDEN' });

        // Existing (non-new) document save() and deleteOne() are also blocked
        const existingDoc = new OfflineModel({
          deploymentNamespace: 'prod:deviceq',
          kueJobId: '1',
          ownerId: 'worker-1'
        });
        existingDoc.$isNew = false;
        await expect(existingDoc.save())
          .rejects.toMatchObject({ code: 'JOURNAL_INSERT_ONLY_FORBIDDEN' });
        await expect(existingDoc.deleteOne())
          .rejects.toMatchObject({ code: 'JOURNAL_INSERT_ONLY_FORBIDDEN' });
        await expect(existingDoc.updateOne({ $set: { ownerId: 'attacker' } }))
          .rejects.toMatchObject({ code: 'JOURNAL_INSERT_ONLY_FORBIDDEN' });
      });
  });

  describe('No secrets, no task bodies, no keys, and no error text', () => {
    const forbiddenFields = [
      ['task', { cmd: 'set-tunnel', psk: 'secret' }],
      ['tasks', [{ cmd: 'set-tunnel' }]],
      ['taskBody', '{"psk":"supersecret"}'],
      ['body', 'raw-body'],
      ['message', { tasks: [] }],
      ['payload', { psk: 'abc' }],
      ['data', { message: {} }],
      ['response', { ok: true }],
      ['key', 'wireguard-private-key'],
      ['keys', ['k1']],
      ['psk', '0123456789abcdef0123456789abcdef'],
      ['secret', 'top-secret'],
      ['privateKey', '-----BEGIN PRIVATE KEY-----'],
      ['error', 'some error'],
      ['errorText', 'Socket Connection Error'],
      ['errorMessage', 'Send Timeout'],
      ['stack', 'Error: stack'],
      ['job', { id: '42', data: {} }],
      ['ttl', 3600],
      ['expiresAt', new Date()],
      ['expireAfterSeconds', 60]
    ];

    test('API rejects forbidden task body, key, secret, error text, and TTL fields before DB write',
      async () => {
        const store = createInMemoryJournalStore();
        for (const [field, value] of forbiddenFields) {
          await expect(acquireLegacyReplayPermit({
            store,
            deploymentNamespace: 'prod:deviceq',
            kueJobId: '42',
            ownerId: 'worker-1',
            [field]: value
          })).rejects.toMatchObject({ code: 'FORBIDDEN_JOURNAL_FIELD', status: 400 });

          await expect(readLegacyReplayTombstone({
            store,
            deploymentNamespace: 'prod:deviceq',
            kueJobId: '42',
            [field]: value
          })).rejects.toMatchObject({ code: 'FORBIDDEN_JOURNAL_FIELD', status: 400 });
        }
        expect(store.recordedCreates).toHaveLength(0);
        expect(store.recordedReads).toHaveLength(0);
      });

    test('API and schema reject secret-like values in deploymentNamespace and ownerId',
      async () => {
        const store = createInMemoryJournalStore();
        const offlineConn = mongoose.createConnection();
        const OfflineModel = createLegacyReplayJournalModel(offlineConn);

        const secretValues = [
          '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBg\n-----END PRIVATE KEY-----',
          'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.' +
            'eyJzdWIiOiIxMjM0NTY3OCJ9.SflKxwRJSMeKKF2QT4fwpMeJf36POk6y',
          '0123456789abcdef0123456789abcdef',
          'psk:deadbeef1234',
          'secret:my-token'
        ];

        for (const secretVal of secretValues) {
          await expect(acquireLegacyReplayPermit({
            store,
            deploymentNamespace: secretVal,
            kueJobId: '42',
            ownerId: 'worker-1'
          })).rejects.toMatchObject({ code: 'SECRET_LIKE_VALUE_REJECTED', status: 400 });

          await expect(acquireLegacyReplayPermit({
            store,
            deploymentNamespace: 'prod:deviceq',
            kueJobId: '42',
            ownerId: secretVal
          })).rejects.toMatchObject({ code: 'SECRET_LIKE_VALUE_REJECTED', status: 400 });

          const schemaDoc = new OfflineModel({
            deploymentNamespace: 'prod:deviceq',
            kueJobId: '42',
            ownerId: secretVal
          });
          expect(schemaDoc.validateSync()).toBeTruthy();
        }
        expect(store.recordedCreates).toHaveLength(0);
      });

    test('Mongoose strict: throw rejects extra fields and persisted doc has only metadata keys',
      async () => {
        const offlineConn = mongoose.createConnection();
        const OfflineModel = createLegacyReplayJournalModel(offlineConn);

        expect(() => new OfflineModel({
          deploymentNamespace: 'prod:deviceq',
          kueJobId: '42',
          ownerId: 'worker-1',
          taskBody: 'secret-task-body'
        })).toThrow(/not in schema/i);

        expect(() => new OfflineModel({
          deploymentNamespace: 'prod:deviceq',
          kueJobId: '42',
          ownerId: 'worker-1',
          errorText: 'raw error message'
        })).toThrow(/not in schema/i);

        const store = createInMemoryJournalStore();
        await acquireLegacyReplayPermit({
          store,
          deploymentNamespace: 'prod:deviceq',
          kueJobId: '42',
          ownerId: 'worker-1'
        });
        const stored = store.rowsByKey.get('prod:deviceq::42');
        expect(Object.keys(stored).sort()).toEqual([...ALLOWED_JOURNAL_DOCUMENT_FIELDS].sort());
      });
  });
});
