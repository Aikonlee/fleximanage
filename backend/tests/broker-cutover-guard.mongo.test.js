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

  test(
    'handles commitTransaction UnknownTransactionCommitResult after real replica-set commit ' +
    'via same-session retry and primary majority read-back without aborting, and classifies ' +
    'unproven unknown commit as CUTOVER_BASELINE_COMMIT_UNKNOWN',
    async () => {
      const makeUnknownCommitErr = (msg) => {
        const err = new Error(msg);
        err.errorLabels = ['UnknownTransactionCommitResult'];
        err.hasErrorLabel = (label) => err.errorLabels.includes(label);
        return err;
      };

      // Case 1: Real replica-set commit succeeds on attempt 1, ACK is lost with
      // UnknownTransactionCommitResult on ALL bounded retries -> NEVER aborts, primary majority
      // read-back proves intact epoch-0 baseline pair
      const origStartSession = connection.startSession.bind(connection);
      let capturedSession = null;
      let commitCalls = 0;
      let abortCalls = 0;
      const startSessionSpy = jest.spyOn(connection, 'startSession')
        .mockImplementationOnce(async (...args) => {
          const session = await origStartSession(...args);
          capturedSession = session;
          const origCommit = session.commitTransaction.bind(session);
          const origAbort = session.abortTransaction.bind(session);
          let realCommitted = false;
          session.commitTransaction = async (...cArgs) => {
            commitCalls += 1;
            if (!realCommitted) {
              realCommitted = true;
              await origCommit(...cArgs);
            }
            throw makeUnknownCommitErr('Simulated lost ACK after real replica-set commit');
          };
          session.abortTransaction = async (...aArgs) => {
            abortCalls += 1;
            return origAbort(...aArgs);
          };
          return session;
        });

      const proven = await cutoverGuard.initializeCutoverState({
        cutoverStore: DispatchCutoverState,
        markerStore: DispatchCutoverMarker,
        workerStore: DispatchWorkerCapability,
        updatedBy: 'ops-integration',
        reason: 'lost ACK after real commit'
      });

      startSessionSpy.mockRestore();
      expect(capturedSession).toBeTruthy();
      expect(proven).toMatchObject({ mode: 'legacy', epoch: 0 });
      expect(commitCalls).toBe(5);
      expect(abortCalls).toBe(0);
      expect(await DispatchCutoverState.countDocuments({})).toBe(1);
      expect(await DispatchCutoverMarker.countDocuments({})).toBe(1);

      // Case 2: Real replica-set commit never becomes visible while commitTransaction throws
      // UnknownTransactionCommitResult -> production NEVER calls abortTransaction() or claims
      // rollback, and classifies the unproven outcome as CUTOVER_BASELINE_COMMIT_UNKNOWN.
      //
      // Driver note: This test intercepts session.commitTransaction() and throws BEFORE invoking
      // the real MongoDB Node driver commitTransaction(), so the driver's internal transaction
      // state never transitions out of TRANSACTION_IN_PROGRESS (unlike a real commit attempt,
      // whose finally block transitions the session to TRANSACTION_COMMITTED even on
      // UnknownTransactionCommitResult). When production skips explicit safeAbortTransaction()
      // (commitAttempted === true) and closes the session via safeEndSession(), the driver's
      // ClientSession.endSession() sees session.inTransaction() === true and auto-aborts the
      // still-active transaction during cleanup. Wrapping endSession() strictly distinguishes
      // production-initiated aborts (must be 0) from that driver cleanup auto-abort.
      await Promise.all([
        DispatchCutoverState.deleteMany({}),
        DispatchCutoverMarker.deleteMany({})
      ]);
      cutoverGuard.resetRuntime();

      let unknownCommitCalls = 0;
      let unknownProductionAbortCalls = 0;
      let unknownDriverEndSessionAbortCalls = 0;
      let unknownEndSessionCalls = 0;
      let insideEndSession = false;
      const startSessionSpy2 = jest.spyOn(connection, 'startSession')
        .mockImplementationOnce(async (...args) => {
          const session = await origStartSession(...args);
          const origAbort = session.abortTransaction.bind(session);
          const origEndSession = session.endSession.bind(session);
          session.commitTransaction = async () => {
            unknownCommitCalls += 1;
            throw makeUnknownCommitErr('Simulated lost commit request before primary ack');
          };
          session.abortTransaction = async (...aArgs) => {
            if (insideEndSession) {
              unknownDriverEndSessionAbortCalls += 1;
            } else {
              unknownProductionAbortCalls += 1;
            }
            return origAbort(...aArgs);
          };
          session.endSession = async (...eArgs) => {
            unknownEndSessionCalls += 1;
            insideEndSession = true;
            try {
              return await origEndSession(...eArgs);
            } finally {
              insideEndSession = false;
            }
          };
          return session;
        });

      let unknownErr = null;
      try {
        await cutoverGuard.initializeCutoverState({
          cutoverStore: DispatchCutoverState,
          markerStore: DispatchCutoverMarker,
          workerStore: DispatchWorkerCapability,
          updatedBy: 'ops-integration',
          reason: 'unproven unknown commit'
        });
      } catch (err) {
        unknownErr = err;
      }

      startSessionSpy2.mockRestore();
      expect(unknownErr).toBeTruthy();
      expect(unknownErr.code).toBe('CUTOVER_BASELINE_COMMIT_UNKNOWN');
      expect(unknownErr.status).toBe(503);
      expect(unknownErr.message).not.toMatch(/Neither DispatchCutoverState nor/i);
      expect(unknownCommitCalls).toBe(5);
      expect(unknownProductionAbortCalls).toBe(0);
      expect(unknownEndSessionCalls).toBe(1);
      expect(unknownDriverEndSessionAbortCalls).toBe(1);
      expect(await DispatchCutoverState.countDocuments({})).toBe(0);
      expect(await DispatchCutoverMarker.countDocuments({})).toBe(0);
    }
  );

  test(
    'barrier-based init-before-commit vs registerWorkerCapability ordering fails registration ' +
    'closed with zero worker rows while init commits intact epoch-0 baseline',
    async () => {
      const regConfigs = {
        get: (k) => ({
          brokerCutoverGuardEnabled: false,
          brokerPreDispatchFenceEnabled: false,
          brokerOutboxRelayEnabled: false
        }[k])
      };

      const origStartSession = connection.startSession.bind(connection);
      let releaseInitCommit;
      let signalInitBeforeCommit;
      const initBeforeCommit = new Promise((resolve) => {
        signalInitBeforeCommit = resolve;
      });
      const startSessionSpy = jest.spyOn(connection, 'startSession')
        .mockImplementationOnce(async (...args) => {
          const session = await origStartSession(...args);
          const origCommit = session.commitTransaction.bind(session);
          session.commitTransaction = async (...cArgs) => {
            signalInitBeforeCommit();
            await new Promise((resolve) => { releaseInitCommit = resolve; });
            return origCommit(...cArgs);
          };
          return session;
        });

      const initPromise = cutoverGuard.initializeCutoverState({
        cutoverStore: DispatchCutoverState,
        markerStore: DispatchCutoverMarker,
        workerStore: DispatchWorkerCapability,
        updatedBy: 'ops-integration',
        reason: 'barrier init paused before commit'
      });

      // Wait until init has staged BOTH state + marker inside its real replica-set txn
      await initBeforeCommit;
      startSessionSpy.mockRestore();

      // Concurrent worker registration MUST NOT see uncommitted baseline and MUST fail closed
      await expect(cutoverGuard.registerWorkerCapability({
        cutoverStore: DispatchCutoverState,
        markerStore: DispatchCutoverMarker,
        workerStore: DispatchWorkerCapability,
        workerId: 'worker-race-before-commit',
        configs: regConfigs
      })).rejects.toMatchObject({ code: 'CUTOVER_BASELINE_UNINITIALIZED', status: 503 });
      expect(await DispatchWorkerCapability.countDocuments({})).toBe(0);

      releaseInitCommit();
      const initResult = await initPromise;
      expect(initResult).toMatchObject({ mode: 'legacy', epoch: 0 });
      expect(await DispatchCutoverState.countDocuments({})).toBe(1);
      expect(await DispatchCutoverMarker.countDocuments({})).toBe(1);
      expect(await DispatchWorkerCapability.countDocuments({})).toBe(0);
    }
  );

  test(
    'barrier-based registration-before-init and precheck-gap orderings serialize cleanly, and ' +
    'partial baseline rejects registration with rollback',
    async () => {
      const regConfigs = {
        get: (k) => ({
          brokerCutoverGuardEnabled: false,
          brokerPreDispatchFenceEnabled: false,
          brokerOutboxRelayEnabled: false
        }[k])
      };

      // Sub-case A: Init pauses AFTER zero-worker precheck (right at startSession), while
      // registerWorkerCapability races on empty DB -> registration fails closed (0 workers),
      // then init resumes and commits cleanly
      const origStartSession = connection.startSession.bind(connection);
      let releaseInitStartSession;
      let signalInitAfterPrecheck;
      const initAfterPrecheck = new Promise((resolve) => {
        signalInitAfterPrecheck = resolve;
      });
      const startSpy = jest.spyOn(connection, 'startSession')
        .mockImplementationOnce(async (...args) => {
          signalInitAfterPrecheck();
          await new Promise((resolve) => { releaseInitStartSession = resolve; });
          return origStartSession(...args);
        });

      const initPromiseA = cutoverGuard.initializeCutoverState({
        cutoverStore: DispatchCutoverState,
        markerStore: DispatchCutoverMarker,
        workerStore: DispatchWorkerCapability,
        updatedBy: 'ops-integration',
        reason: 'barrier init paused after zero-worker precheck'
      });

      await initAfterPrecheck;
      startSpy.mockRestore();

      await expect(cutoverGuard.registerWorkerCapability({
        cutoverStore: DispatchCutoverState,
        markerStore: DispatchCutoverMarker,
        workerStore: DispatchWorkerCapability,
        workerId: 'worker-race-precheck-gap',
        configs: regConfigs
      })).rejects.toMatchObject({ code: 'CUTOVER_BASELINE_UNINITIALIZED', status: 503 });
      expect(await DispatchWorkerCapability.countDocuments({})).toBe(0);

      releaseInitStartSession();
      expect(await initPromiseA).toMatchObject({ mode: 'legacy', epoch: 0 });
      expect(await DispatchWorkerCapability.countDocuments({})).toBe(0);

      // Sub-case B: Reg starts FIRST on empty DB, establishes real snapshot seeing state=null,
      // pauses at barrier while init runs and commits intact epoch-0 pair -> Reg resumes and
      // STILL fails closed with 0 workers; subsequent Reg after commit succeeds cleanly
      await Promise.all([
        DispatchCutoverState.deleteMany({}),
        DispatchCutoverMarker.deleteMany({}),
        DispatchWorkerCapability.deleteMany({})
      ]);
      cutoverGuard.resetRuntime();

      const origStateUpdate = DispatchCutoverState.findOneAndUpdate.bind(DispatchCutoverState);
      let releaseRegAfterNullState;
      let signalRegObservedNull;
      const regObservedNull = new Promise((resolve) => {
        signalRegObservedNull = resolve;
      });
      const stateUpdateSpy = jest.spyOn(DispatchCutoverState, 'findOneAndUpdate')
        .mockImplementationOnce(async (...args) => {
          const result = await origStateUpdate(...args);
          signalRegObservedNull();
          await new Promise((resolve) => { releaseRegAfterNullState = resolve; });
          return result;
        });

      const regPromiseB = cutoverGuard.registerWorkerCapability({
        cutoverStore: DispatchCutoverState,
        markerStore: DispatchCutoverMarker,
        workerStore: DispatchWorkerCapability,
        workerId: 'worker-started-before-init',
        configs: regConfigs
      });

      await regObservedNull;
      stateUpdateSpy.mockRestore();

      // Init runs and commits intact epoch-0 baseline while Reg is paused inside its snapshot
      const initResultB = await cutoverGuard.initializeCutoverState({
        cutoverStore: DispatchCutoverState,
        markerStore: DispatchCutoverMarker,
        workerStore: DispatchWorkerCapability,
        updatedBy: 'ops-integration',
        reason: 'init commits while earlier reg snapshot paused'
      });
      expect(initResultB).toMatchObject({ mode: 'legacy', epoch: 0 });

      releaseRegAfterNullState();
      await expect(regPromiseB).rejects.toMatchObject({
        code: 'CUTOVER_BASELINE_UNINITIALIZED',
        status: 503
      });
      expect(await DispatchWorkerCapability.countDocuments({})).toBe(0);

      // Post-commit registration succeeds atomically and increments coordination counter
      const registered = await cutoverGuard.registerWorkerCapability({
        cutoverStore: DispatchCutoverState,
        markerStore: DispatchCutoverMarker,
        workerStore: DispatchWorkerCapability,
        workerId: 'worker-post-commit-ok',
        configs: regConfigs
      });
      expect(registered).toMatchObject({ workerId: 'worker-post-commit-ok', status: 'active' });
      expect(await DispatchWorkerCapability.countDocuments({})).toBe(1);
      const stateAfterReg = await DispatchCutoverState.findOne({
        scope: cutoverGuard.SCOPED_REPROVISION_SCOPE
      }).lean();
      expect(stateAfterReg.registrationSeq).toBe(1);

      // Partial baseline (marker deleted) rejects new worker registration & rolls back seq
      await DispatchCutoverMarker.deleteMany({});
      await expect(cutoverGuard.registerWorkerCapability({
        cutoverStore: DispatchCutoverState,
        markerStore: DispatchCutoverMarker,
        workerStore: DispatchWorkerCapability,
        workerId: 'worker-partial-rejected',
        configs: regConfigs
      })).rejects.toMatchObject({ code: 'CUTOVER_MARKER_MISSING', status: 503 });
      expect(await DispatchWorkerCapability.countDocuments({})).toBe(1);
      const stateAfterPartial = await DispatchCutoverState.findOne({
        scope: cutoverGuard.SCOPED_REPROVISION_SCOPE
      }).lean();
      expect(stateAfterPartial.registrationSeq).toBe(1);
    }
  );

  test(
    'pre-existing stopped worker with missing baseline fails closed for BOTH ' +
    'initializeCutoverState and registerWorkerCapability on real replica set',
    async () => {
      await DispatchWorkerCapability.create({
        workerId: 'worker-preexisting-stopped',
        scope: cutoverGuard.SCOPED_REPROVISION_SCOPE,
        role: 'all',
        supportsCutoverGuard: false,
        guardVersion: 0,
        cutoverGuardEnabled: false,
        preDispatchFenceEnabled: false,
        outboxRelayEnabled: false,
        status: 'stopped'
      });

      const regConfigs = {
        get: (k) => ({
          brokerCutoverGuardEnabled: false,
          brokerPreDispatchFenceEnabled: false,
          brokerOutboxRelayEnabled: false
        }[k])
      };

      const [initOutcome, regOutcome] = await Promise.allSettled([
        cutoverGuard.initializeCutoverState({
          cutoverStore: DispatchCutoverState,
          markerStore: DispatchCutoverMarker,
          workerStore: DispatchWorkerCapability,
          updatedBy: 'ops-integration',
          reason: 'reject pre-existing stopped worker'
        }),
        cutoverGuard.registerWorkerCapability({
          cutoverStore: DispatchCutoverState,
          markerStore: DispatchCutoverMarker,
          workerStore: DispatchWorkerCapability,
          workerId: 'worker-new-rejected',
          configs: regConfigs
        })
      ]);

      expect(initOutcome.status).toBe('rejected');
      expect(initOutcome.reason).toMatchObject({
        code: 'CUTOVER_STATE_MISSING_WITH_WORKER_RECORDS',
        status: 409
      });
      expect(regOutcome.status).toBe('rejected');
      expect(regOutcome.reason).toMatchObject({
        code: 'CUTOVER_STATE_MISSING_WITH_WORKER_RECORDS',
        status: 503
      });

      expect(await DispatchCutoverState.countDocuments({})).toBe(0);
      expect(await DispatchCutoverMarker.countDocuments({})).toBe(0);
      expect(await DispatchWorkerCapability.countDocuments({})).toBe(1);
      const remaining = await DispatchWorkerCapability.find({}).lean();
      expect(remaining[0].workerId).toBe('worker-preexisting-stopped');
      expect(remaining[0].status).toBe('stopped');
    }
  );
});
