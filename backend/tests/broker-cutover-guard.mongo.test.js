/** @jest-environment node */
'use strict';

// Isolated real MongoDB replica-set integration test for atomic baseline initialization
// transactions, abort rollback, unique indexes, and concurrent initializers.
// Skipped offline unless MONGO_CUTOVER_TEST_URL is explicitly set to an isolated non-default
// loopback scratch replica-set URI (e.g.
// mongodb://127.0.0.1:27098/flexi_cutover_scratch?replicaSet=rs0).
const testUrl = process.env.MONGO_CUTOVER_TEST_URL;
const { assertExplicitMongoTarget } = require('../broker/outboxRelay');

if (testUrl) {
  assertExplicitMongoTarget(testUrl, { requireIsolatedLoopback: true });
}

let connection;
let DispatchCutoverState;
let DispatchCutoverMarker;
let DispatchWorkerCapability;
let cutoverGuard;

if (testUrl) {
  jest.doMock('../mongoConns', () => {
    const mongooseLib = require('mongoose');
    const isolated = mongooseLib.createConnection();
    return () => ({ getMainDB: () => isolated });
  });
  connection = require('../mongoConns')().getMainDB();
  ({
    DispatchCutoverState,
    DispatchCutoverMarker,
    DispatchWorkerCapability
  } = require('../models/dispatchCutoverState'));
  cutoverGuard = require('../broker/cutoverGuard');
}

const suite = testUrl ? describe : describe.skip;

suite('Cutover Step 1 isolated MongoDB replica-set baseline initialization', () => {
  beforeAll(async () => {
    await connection.openUri(testUrl, { serverSelectionTimeoutMS: 5000 });
    await connection.dropDatabase();
    await Promise.all([
      DispatchCutoverState.syncIndexes(),
      DispatchCutoverMarker.syncIndexes(),
      DispatchWorkerCapability.syncIndexes()
    ]);
  });

  beforeEach(async () => {
    cutoverGuard.resetRuntime();
    await Promise.all([
      DispatchCutoverState.deleteMany({}),
      DispatchCutoverMarker.deleteMany({}),
      DispatchWorkerCapability.deleteMany({})
    ]);
  });

  afterAll(async () => {
    cutoverGuard.resetRuntime();
    if (connection.readyState === 1) await connection.dropDatabase();
    await connection.close();
  });

  test(
    'aborts replica-set transaction on second write failure leaving NEITHER record, then commits ' +
    'atomically on clean retry',
    async () => {
      expect(DispatchCutoverState.db).toBe(connection);
      expect(DispatchCutoverMarker.db).toBe(connection);
      expect(DispatchCutoverState.db).toBe(DispatchCutoverMarker.db);

      const markerCreateSpy = jest.spyOn(DispatchCutoverMarker, 'create')
        .mockRejectedValueOnce(new Error('Simulated marker write failure'));

      await expect(cutoverGuard.initializeCutoverState({
        cutoverStore: DispatchCutoverState,
        markerStore: DispatchCutoverMarker,
        workerStore: DispatchWorkerCapability,
        updatedBy: 'ops-integration',
        reason: 'simulate abort on second write'
      })).rejects.toMatchObject({ code: 'CUTOVER_BASELINE_TXN_ABORTED', status: 503 });

      markerCreateSpy.mockRestore();

      // Real replica-set transaction rollback: NEITHER collection has a document
      expect(await DispatchCutoverState.countDocuments({})).toBe(0);
      expect(await DispatchCutoverMarker.countDocuments({})).toBe(0);

      // Clean retry atomically commits BOTH epoch-0 baseline documents
      const initialized = await cutoverGuard.initializeCutoverState({
        cutoverStore: DispatchCutoverState,
        markerStore: DispatchCutoverMarker,
        workerStore: DispatchWorkerCapability,
        updatedBy: 'ops-integration',
        reason: 'atomic baseline init'
      });
      expect(initialized).toMatchObject({ mode: 'legacy', epoch: 0 });
      expect(await DispatchCutoverState.countDocuments({})).toBe(1);
      expect(await DispatchCutoverMarker.countDocuments({})).toBe(1);
    }
  );

  test(
    'converges cleanly under concurrent initializeCutoverState calls with real unique indexes',
    async () => {
      const results = await Promise.all([
        cutoverGuard.initializeCutoverState({
          cutoverStore: DispatchCutoverState,
          markerStore: DispatchCutoverMarker,
          workerStore: DispatchWorkerCapability,
          updatedBy: 'ops-concurrent-1',
          reason: 'concurrent init 1'
        }),
        cutoverGuard.initializeCutoverState({
          cutoverStore: DispatchCutoverState,
          markerStore: DispatchCutoverMarker,
          workerStore: DispatchWorkerCapability,
          updatedBy: 'ops-concurrent-2',
          reason: 'concurrent init 2'
        }),
        cutoverGuard.initializeCutoverState({
          cutoverStore: DispatchCutoverState,
          markerStore: DispatchCutoverMarker,
          workerStore: DispatchWorkerCapability,
          updatedBy: 'ops-concurrent-3',
          reason: 'concurrent init 3'
        })
      ]);

      for (const r of results) {
        expect(r).toMatchObject({ mode: 'legacy', epoch: 0 });
      }
      expect(await DispatchCutoverState.countDocuments({})).toBe(1);
      expect(await DispatchCutoverMarker.countDocuments({})).toBe(1);
    }
  );

  test(
    'is idempotent on intact epoch-0 pair and rejects pre-existing partial or advanced states ' +
    'without self-heal',
    async () => {
      await cutoverGuard.initializeCutoverState({
        cutoverStore: DispatchCutoverState,
        markerStore: DispatchCutoverMarker,
        workerStore: DispatchWorkerCapability,
        updatedBy: 'ops-integration',
        reason: 'initial baseline'
      });

      // Idempotent intact pair
      const again = await cutoverGuard.initializeCutoverState({
        cutoverStore: DispatchCutoverState,
        markerStore: DispatchCutoverMarker,
        workerStore: DispatchWorkerCapability,
        updatedBy: 'ops-integration',
        reason: 'idempotent re-run'
      });
      expect(again).toMatchObject({ mode: 'legacy', epoch: 0 });

      // State-only partial pair -> fail closed without recreating marker
      await DispatchCutoverMarker.deleteMany({});
      cutoverGuard.resetRuntime();
      await expect(cutoverGuard.initializeCutoverState({
        cutoverStore: DispatchCutoverState,
        markerStore: DispatchCutoverMarker,
        workerStore: DispatchWorkerCapability,
        updatedBy: 'ops-integration',
        reason: 'reject state-only partial pair'
      })).rejects.toMatchObject({ code: 'CUTOVER_MARKER_MISSING', status: 409 });
      expect(await DispatchCutoverMarker.countDocuments({})).toBe(0);

      // Marker-only partial pair -> fail closed without recreating state
      await DispatchCutoverState.deleteMany({});
      await DispatchCutoverMarker.create({
        scope: cutoverGuard.SCOPED_REPROVISION_SCOPE,
        highestMode: 'legacy',
        highestEpoch: 0,
        highestRank: 0,
        baselineInitialized: true,
        baselineInitializedAt: new Date(),
        lastAdvancedAt: null,
        updatedBy: 'ops-integration',
        lastTransitionReason: 'seed partial marker'
      });
      cutoverGuard.resetRuntime();
      await expect(cutoverGuard.initializeCutoverState({
        cutoverStore: DispatchCutoverState,
        markerStore: DispatchCutoverMarker,
        workerStore: DispatchWorkerCapability,
        updatedBy: 'ops-integration',
        reason: 'reject marker-only partial pair'
      })).rejects.toMatchObject({ code: 'CUTOVER_STATE_MISSING_AFTER_INIT', status: 409 });
      expect(await DispatchCutoverState.countDocuments({})).toBe(0);

      // Advanced state (draining epoch 1) -> fail closed
      await DispatchCutoverMarker.deleteMany({});
      cutoverGuard.resetRuntime();
      await cutoverGuard.initializeCutoverState({
        cutoverStore: DispatchCutoverState,
        markerStore: DispatchCutoverMarker,
        workerStore: DispatchWorkerCapability,
        updatedBy: 'ops-integration',
        reason: 're-init cleanly'
      });
      await cutoverGuard.transitionToDraining({
        cutoverStore: DispatchCutoverState,
        markerStore: DispatchCutoverMarker,
        expectedEpoch: 0,
        updatedBy: 'ops-integration',
        reason: 'advance to draining'
      });
      await expect(cutoverGuard.initializeCutoverState({
        cutoverStore: DispatchCutoverState,
        markerStore: DispatchCutoverMarker,
        workerStore: DispatchWorkerCapability,
        updatedBy: 'ops-integration',
        reason: 'reject advanced state'
      })).rejects.toMatchObject({ code: 'CUTOVER_MONOTONICITY_MARKER_VIOLATION', status: 409 });
    }
  );
});
