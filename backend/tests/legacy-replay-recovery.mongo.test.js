/** @jest-environment node */
'use strict';

// Explicit opt-in only: this suite may drop its database and therefore requires a dedicated,
// non-default loopback replica-set URI. It never uses the application's default Mongo URI.
const testUrl = process.env.MONGO_LEGACY_REPLAY_RECOVERY_TEST_URL;
const { assertExplicitMongoTarget } = require('../broker/outboxRelay');
const mongoose = require('mongoose');
const {
  createLegacyReplayRecoveryModel
} = require('../models/legacyReplayRecovery');

if (testUrl) {
  assertExplicitMongoTarget(testUrl, { requireIsolatedLoopback: true });
}

let connection;
let Recovery;
let Journal;
let armLegacyReplayRecovery;
let ensureLegacyReplayRecoveryIndex;
let readLegacyReplayRecovery;
let reserveLegacyReplayRecovery;
let retireLegacyReplayRecovery;
let holdLegacyReplayRecovery;
let isAuthenticLocalPermit;
let mintLegacyReplayPermitForCommittedClaim;
let prepareLegacyReplayRecoveryPermit;

if (testUrl) {
  jest.doMock('../mongoConns', () => {
    const mongooseLib = require('mongoose');
    const isolated = mongooseLib.createConnection();
    return () => ({ getMainDB: () => isolated });
  });
  connection = require('../mongoConns')().getMainDB();
  Recovery = require('../models/legacyReplayRecovery').getLegacyReplayRecoveryModel();
  Journal = require('../models/legacyReplayJournal').getLegacyReplayJournalModel();
  ({
    armLegacyReplayRecovery,
    ensureLegacyReplayRecoveryIndex,
    readLegacyReplayRecovery,
    reserveLegacyReplayRecovery,
    retireLegacyReplayRecovery,
    holdLegacyReplayRecovery
  } = require('../broker/legacyReplayRecovery'));
  ({
    isAuthenticLocalPermit,
    mintLegacyReplayPermitForCommittedClaim
  } = require('../broker/legacyReplayJournal'));
  ({
    prepareLegacyReplayRecoveryPermit
  } = require('../broker/legacyReplayRecoveryPermit'));
}

const suite = testUrl ? describe : describe.skip;

function makeIdentity (jobId) {
  return {
    deploymentNamespace: 'recovery-integration:deviceq',
    kueJobId: String(jobId),
    ownerExecutionToken: `worker:execution-${jobId}`,
    organizationId: 'org-integration',
    tunnelId: `tunnel-${jobId}`,
    generation: 1,
    operationId: `operation-${jobId}`,
    action: 'reprovision',
    side: 'local',
    machineId: `machine-${jobId}`
  };
}

// Local-only simulated send gate: records a fake frame and increments a counter ONLY when a
// granted decision carries an authentic caller-owned permit for the exact binding. It never
// opens a socket or touches a device/Kue/Redis path.
function makeSimulatedSendGate () {
  const state = { sendCount: 0, frames: [] };
  function attempt (decision, identity) {
    const authentic = Boolean(
      decision &&
      decision.granted === true &&
      decision.permit &&
      isAuthenticLocalPermit(decision.permit, {
        deploymentNamespace: identity.deploymentNamespace,
        kueJobId: identity.kueJobId,
        ownerId: identity.ownerExecutionToken
      })
    );
    if (!(decision && decision.granted === true && authentic)) {
      return false;
    }
    state.sendCount += 1;
    state.frames.push(Object.freeze({
      kind: 'simulated-frame',
      deploymentNamespace: identity.deploymentNamespace,
      kueJobId: identity.kueJobId,
      permitId: decision.permit.permitId
    }));
    return true;
  }
  return { state, attempt };
}

function recoveryQuery (identity) {
  return {
    deploymentNamespace: identity.deploymentNamespace,
    kueJobId: identity.kueJobId
  };
}

suite('Legacy Replay Recovery isolated loopback MongoDB transaction integration', () => {
  beforeAll(async () => {
    await connection.openUri(testUrl, { serverSelectionTimeoutMS: 5000 });
    await connection.dropDatabase();
    await Promise.all([Recovery.syncIndexes(), Journal.syncIndexes()]);
    expect(Recovery.db).toBe(connection);
    expect(Journal.db).toBe(connection);
  });

  beforeEach(async () => {
    await Promise.all([
      Recovery.collection.deleteMany({}),
      Journal.collection.deleteMany({})
    ]);
  });

  afterAll(async () => {
    if (connection && connection.readyState === 1) {
      await connection.dropDatabase();
      await connection.close();
    }
  });

  test('rolls back both transaction writes on failure, then commits the tombstone and armed state',
    async () => {
      const identity = makeIdentity(92001);
      await expect(reserveLegacyReplayRecovery({ recoveryStore: Recovery, identity }))
        .resolves.toMatchObject({ status: 'reserved', version: 0 });

      const updateSpy = jest.spyOn(Recovery, 'findOneAndUpdate')
        .mockRejectedValueOnce(new Error('simulated second transaction write failure'));
      await expect(armLegacyReplayRecovery({
        recoveryStore: Recovery,
        journalStore: Journal,
        connection,
        identity,
        expectedVersion: 0
      })).rejects.toThrow('simulated second transaction write failure');
      updateSpy.mockRestore();

      expect(await Journal.countDocuments({
        deploymentNamespace: identity.deploymentNamespace,
        kueJobId: identity.kueJobId
      })).toBe(0);
      expect(await Recovery.findOne({
        deploymentNamespace: identity.deploymentNamespace,
        kueJobId: identity.kueJobId
      }).lean()).toMatchObject({ status: 'reserved', version: 0 });

      const transactionalUpdate = jest.spyOn(Recovery, 'findOneAndUpdate');
      const armed = await armLegacyReplayRecovery({
        recoveryStore: Recovery,
        journalStore: Journal,
        connection,
        identity,
        expectedVersion: 0
      });
      expect(transactionalUpdate.mock.calls[0][2]).toMatchObject({ session: expect.anything() });
      expect(transactionalUpdate.mock.calls[0][2]).not.toHaveProperty('writeConcern');
      transactionalUpdate.mockRestore();
      expect(armed).toMatchObject({
        status: 'armed',
        armed: true,
        version: 1,
        sendAllowed: false
      });
      expect(await Journal.countDocuments({
        deploymentNamespace: identity.deploymentNamespace,
        kueJobId: identity.kueJobId
      })).toBe(1);
      expect(await Recovery.findOne({
        deploymentNamespace: identity.deploymentNamespace,
        kueJobId: identity.kueJobId
      }).lean()).toMatchObject({ status: 'armed', version: 1 });
    });

  test('reads the persisted recovery projection without a send permission', async () => {
    const identity = makeIdentity(92003);
    await reserveLegacyReplayRecovery({ recoveryStore: Recovery, identity });

    const beforeArm = await readLegacyReplayRecovery({ recoveryStore: Recovery, identity });
    expect(beforeArm).toMatchObject({
      found: true,
      status: 'reserved',
      version: 0,
      sendAllowed: false,
      integrationGate: 'STAGE2_RECOVERY_PERMIT_INTEGRATION_REQUIRED'
    });

    await armLegacyReplayRecovery({
      recoveryStore: Recovery,
      journalStore: Journal,
      connection,
      identity,
      expectedVersion: 0
    });

    const afterArm = await readLegacyReplayRecovery({ recoveryStore: Recovery, identity });
    expect(afterArm).toMatchObject({
      found: true,
      status: 'armed',
      version: 1,
      sendAllowed: false,
      integrationGate: 'STAGE2_RECOVERY_PERMIT_INTEGRATION_REQUIRED'
    });
  });

  test('mints a recovery permit exactly once from a committed tombstone and armed recovery',
    async () => {
      const identity = makeIdentity(92005);
      await reserveLegacyReplayRecovery({ recoveryStore: Recovery, identity });
      const armed = await armLegacyReplayRecovery({
        recoveryStore: Recovery,
        journalStore: Journal,
        connection,
        identity,
        expectedVersion: 0
      });
      expect(armed).toMatchObject({ status: 'armed', armed: true, version: 1 });

      const first = await mintLegacyReplayPermitForCommittedClaim({
        store: Journal,
        recoveryStore: Recovery,
        deploymentNamespace: identity.deploymentNamespace,
        kueJobId: identity.kueJobId,
        ownerId: identity.ownerExecutionToken
      });
      expect(first).toMatchObject({
        granted: true,
        outcome: 'granted',
        reason: 'committed_recovery_claim'
      });
      expect(isAuthenticLocalPermit(first.permit, {
        deploymentNamespace: identity.deploymentNamespace,
        kueJobId: identity.kueJobId,
        ownerId: identity.ownerExecutionToken
      })).toBe(true);

      const persisted = await Recovery.findOne({
        deploymentNamespace: identity.deploymentNamespace,
        kueJobId: identity.kueJobId
      }).lean();
      expect(persisted.permitMintedAt).toBeInstanceOf(Date);

      const second = await mintLegacyReplayPermitForCommittedClaim({
        store: Journal,
        recoveryStore: Recovery,
        deploymentNamespace: identity.deploymentNamespace,
        kueJobId: identity.kueJobId,
        ownerId: identity.ownerExecutionToken
      });
      expect(second).toMatchObject({
        granted: false,
        outcome: 'denied_duplicate',
        reason: 'recovery_not_armed_or_already_minted',
        permit: null
      });
    });

  test('prepares a recovery permit through reserve, arm, and one-time mint',
    async () => {
      const identity = makeIdentity(92006);
      const first = await prepareLegacyReplayRecoveryPermit({
        recoveryStore: Recovery,
        journalStore: Journal,
        connection,
        identity
      });

      expect(first).toMatchObject({
        granted: true,
        outcome: 'granted',
        reason: 'committed_recovery_claim'
      });
      expect(isAuthenticLocalPermit(first.permit, {
        deploymentNamespace: identity.deploymentNamespace,
        kueJobId: identity.kueJobId,
        ownerId: identity.ownerExecutionToken
      })).toBe(true);

      const persisted = await Recovery.findOne({
        deploymentNamespace: identity.deploymentNamespace,
        kueJobId: identity.kueJobId
      }).lean();
      expect(persisted).toMatchObject({ status: 'armed', version: 1 });
      expect(persisted.permitMintedAt).toBeInstanceOf(Date);

      const second = await prepareLegacyReplayRecoveryPermit({
        recoveryStore: Recovery,
        journalStore: Journal,
        connection,
        identity
      });
      expect(second).toMatchObject({
        granted: false,
        outcome: 'denied_duplicate',
        reason: 'recovery_not_armed_or_already_minted',
        permit: null
      });
    });

  test('prepares a recovery permit using default model getters when stores are omitted',
    async () => {
      const identity = makeIdentity(95001);

      const first = await prepareLegacyReplayRecoveryPermit({ identity });
      expect(first).toMatchObject({
        granted: true,
        outcome: 'granted',
        reason: 'committed_recovery_claim'
      });
      expect(isAuthenticLocalPermit(first.permit, {
        deploymentNamespace: identity.deploymentNamespace,
        kueJobId: identity.kueJobId,
        ownerId: identity.ownerExecutionToken
      })).toBe(true);

      const persisted = await Recovery.findOne(recoveryQuery(identity)).lean();
      expect(persisted).toMatchObject({ status: 'armed', version: 1 });
      expect(persisted.permitMintedAt).toBeInstanceOf(Date);

      expect(await Journal.countDocuments(recoveryQuery(identity))).toBe(1);

      const second = await prepareLegacyReplayRecoveryPermit({ identity });
      expect(second).toMatchObject({
        granted: false,
        outcome: 'denied_duplicate',
        reason: 'recovery_not_armed_or_already_minted',
        permit: null
      });
      expect(await Journal.countDocuments(recoveryQuery(identity))).toBe(1);
      expect(await Recovery.countDocuments(recoveryQuery(identity))).toBe(1);
    });

  test('holds an unminted armed recovery and prevents future permit preparation', async () => {
    const identity = makeIdentity(93001);
    await reserveLegacyReplayRecovery({ recoveryStore: Recovery, identity });
    const armed = await armLegacyReplayRecovery({
      recoveryStore: Recovery,
      journalStore: Journal,
      connection,
      identity,
      expectedVersion: 0
    });

    const held = await holdLegacyReplayRecovery({
      recoveryStore: Recovery,
      identity,
      expectedVersion: armed.version
    });
    expect(held).toMatchObject({
      status: 'held',
      held: true,
      version: 2,
      sendAllowed: false
    });

    const persisted = await Recovery.findOne({
      deploymentNamespace: identity.deploymentNamespace,
      kueJobId: identity.kueJobId
    }).lean();
    expect(persisted).toMatchObject({
      status: 'held',
      disposition: 'manual_review',
      version: 2,
      permitMintedAt: null
    });

    const prepared = await prepareLegacyReplayRecoveryPermit({
      recoveryStore: Recovery,
      journalStore: Journal,
      connection,
      identity
    });
    expect(prepared).toMatchObject({
      granted: false,
      permit: null,
      reason: 'recovery_not_armed',
      status: 'held'
    });

    await expect(holdLegacyReplayRecovery({
      recoveryStore: Recovery,
      identity,
      expectedVersion: 2
    })).resolves.toEqual({
      status: 'denied',
      held: false,
      reason: 'armed_hold_cas_failed'
    });
  });

  test('does not hold or revoke an armed recovery after permit minting', async () => {
    const identity = makeIdentity(93002);
    await reserveLegacyReplayRecovery({ recoveryStore: Recovery, identity });
    const armed = await armLegacyReplayRecovery({
      recoveryStore: Recovery,
      journalStore: Journal,
      connection,
      identity,
      expectedVersion: 0
    });
    const minted = await mintLegacyReplayPermitForCommittedClaim({
      store: Journal,
      recoveryStore: Recovery,
      deploymentNamespace: identity.deploymentNamespace,
      kueJobId: identity.kueJobId,
      ownerId: identity.ownerExecutionToken
    });
    expect(minted.granted).toBe(true);

    await expect(holdLegacyReplayRecovery({
      recoveryStore: Recovery,
      identity,
      expectedVersion: armed.version
    })).resolves.toEqual({
      status: 'denied',
      held: false,
      reason: 'armed_hold_cas_failed'
    });

    const persisted = await Recovery.findOne({
      deploymentNamespace: identity.deploymentNamespace,
      kueJobId: identity.kueJobId
    }).lean();
    expect(persisted.status).toBe('armed');
    expect(persisted.permitMintedAt).toBeInstanceOf(Date);
  });

  test('serializes concurrent retirement and claim without a partial tombstone', async () => {
    const identity = makeIdentity(92002);
    await reserveLegacyReplayRecovery({ recoveryStore: Recovery, identity });

    const updateSpy = jest.spyOn(Recovery, 'findOneAndUpdate');
    const outcomes = await Promise.allSettled([
      armLegacyReplayRecovery({
        recoveryStore: Recovery,
        journalStore: Journal,
        connection,
        identity,
        expectedVersion: 0
      }),
      retireLegacyReplayRecovery({
        recoveryStore: Recovery,
        identity,
        expectedVersion: 0
      })
    ]);
    const retireCalls = updateSpy.mock.calls
      .filter(([, , options]) => options && !options.session)
      .map(([, , options]) => options);
    updateSpy.mockRestore();
    expect(retireCalls).toHaveLength(1);
    expect(retireCalls[0].writeConcern).toEqual({ w: 'majority', j: true });

    const latest = await Recovery.findOne({
      deploymentNamespace: identity.deploymentNamespace,
      kueJobId: identity.kueJobId
    }).lean();
    const tombstones = await Journal.countDocuments({
      deploymentNamespace: identity.deploymentNamespace,
      kueJobId: identity.kueJobId
    });
    expect(['armed', 'retired']).toContain(latest.status);
    if (latest.status === 'armed') {
      expect(latest.version).toBe(1);
      expect(tombstones).toBe(1);
    } else {
      expect(latest.version).toBe(1);
      expect(tombstones).toBe(0);
    }
    expect(outcomes).toHaveLength(2);
  });

  test('provisions the unique recovery index explicitly with majority+j and verifies it',
    async () => {
      const indexConnection = await mongoose.createConnection(testUrl, {
        monitorCommands: true,
        serverSelectionTimeoutMS: 5000
      });
      const IndexRecovery = createLegacyReplayRecoveryModel(indexConnection);
      const createIndexes = [];
      const onCommandStarted = (event) => {
        if (event.commandName === 'createIndexes') {
          createIndexes.push(event.command);
        }
      };
      indexConnection.client.on('commandStarted', onCommandStarted);
      try {
        await IndexRecovery.collection.drop();
        const result = await ensureLegacyReplayRecoveryIndex({ recoveryStore: IndexRecovery });
        expect(result).toEqual({
          indexName: 'uniq_deploymentNamespace_kueJobId',
          verified: true
        });

        const indexes = await IndexRecovery.collection.indexes();
        const index = indexes.find((entry) =>
          entry.name === 'uniq_deploymentNamespace_kueJobId'
        );
        expect(index).toMatchObject({
          key: { deploymentNamespace: 1, kueJobId: 1 },
          unique: true,
          sparse: false
        });
        expect(index.partialFilterExpression).toBeUndefined();
        expect(index.expireAfterSeconds).toBeUndefined();
      } finally {
        indexConnection.client.off('commandStarted', onCommandStarted);
        await indexConnection.close();
      }

      expect(createIndexes).toHaveLength(1);
      const createIndexesCommand = createIndexes[0];
      expect(createIndexesCommand.writeConcern).toEqual({ w: 'majority', j: true });
      expect(createIndexesCommand.indexes).toHaveLength(1);
      const createIndex = createIndexesCommand.indexes[0];
      expect(createIndex.name).toBe('uniq_deploymentNamespace_kueJobId');
      expect(createIndex.unique).toBe(true);
      expect(createIndex.sparse).toBe(false);
      expect(createIndex.key).toBeInstanceOf(Map);
      expect(createIndex.key.get('deploymentNamespace')).toBe(1);
      expect(createIndex.key.get('kueJobId')).toBe(1);
    });

  test('full chain: reserve -> arm -> prepare mints once and sends exactly one simulated frame',
    async () => {
      const identity = makeIdentity(94001);

      await expect(reserveLegacyReplayRecovery({ recoveryStore: Recovery, identity }))
        .resolves.toMatchObject({ status: 'reserved', version: 0 });
      const armed = await armLegacyReplayRecovery({
        recoveryStore: Recovery,
        journalStore: Journal,
        connection,
        identity,
        expectedVersion: 0
      });
      expect(armed).toMatchObject({ status: 'armed', armed: true, version: 1 });

      const prepared = await prepareLegacyReplayRecoveryPermit({
        recoveryStore: Recovery,
        journalStore: Journal,
        connection,
        identity
      });
      expect(prepared).toMatchObject({
        granted: true,
        outcome: 'granted',
        reason: 'committed_recovery_claim'
      });
      expect(isAuthenticLocalPermit(prepared.permit, {
        deploymentNamespace: identity.deploymentNamespace,
        kueJobId: identity.kueJobId,
        ownerId: identity.ownerExecutionToken
      })).toBe(true);

      const persisted = await Recovery.findOne(recoveryQuery(identity)).lean();
      expect(persisted).toMatchObject({ status: 'armed', version: 1 });
      expect(persisted.permitMintedAt).toBeInstanceOf(Date);

      const gate = makeSimulatedSendGate();
      expect(gate.attempt(prepared, identity)).toBe(true);
      expect(gate.state.sendCount).toBe(1);
      expect(gate.state.frames).toHaveLength(1);
      expect(gate.state.frames[0]).toMatchObject({
        kind: 'simulated-frame',
        deploymentNamespace: identity.deploymentNamespace,
        kueJobId: identity.kueJobId,
        permitId: prepared.permit.permitId
      });

      expect(await Journal.countDocuments(recoveryQuery(identity))).toBe(1);
      expect(await Recovery.countDocuments(recoveryQuery(identity))).toBe(1);

      const second = await prepareLegacyReplayRecoveryPermit({
        recoveryStore: Recovery,
        journalStore: Journal,
        connection,
        identity
      });
      expect(second).toMatchObject({
        granted: false,
        outcome: 'denied_duplicate',
        reason: 'recovery_not_armed_or_already_minted',
        permit: null
      });
      expect(gate.attempt(second, identity)).toBe(false);
      expect(gate.state.sendCount).toBe(1);
      expect(await Journal.countDocuments(recoveryQuery(identity))).toBe(1);
    });

  test('crash between arm and prepare still mints once later and sends exactly once', async () => {
    const identity = makeIdentity(94002);

    await reserveLegacyReplayRecovery({ recoveryStore: Recovery, identity });
    await armLegacyReplayRecovery({
      recoveryStore: Recovery,
      journalStore: Journal,
      connection,
      identity,
      expectedVersion: 0
    });

    const observed = await readLegacyReplayRecovery({ recoveryStore: Recovery, identity });
    expect(observed).toMatchObject({ found: true, status: 'armed', version: 1 });
    const persistedBeforePrepare = await Recovery.findOne(recoveryQuery(identity)).lean();
    expect(persistedBeforePrepare).toMatchObject({ status: 'armed', version: 1 });
    expect(persistedBeforePrepare.permitMintedAt).toBeNull();

    const tombstone = await Journal.findOne(recoveryQuery(identity)).lean();
    expect(tombstone).toMatchObject({
      deploymentNamespace: identity.deploymentNamespace,
      kueJobId: identity.kueJobId,
      ownerId: identity.ownerExecutionToken,
      status: 'claimed',
      schemaVersion: 1
    });
    expect(tombstone.createdAt).toBeInstanceOf(Date);
    expect(await Journal.countDocuments(recoveryQuery(identity))).toBe(1);

    const prepared = await prepareLegacyReplayRecoveryPermit({
      recoveryStore: Recovery,
      journalStore: Journal,
      connection,
      identity
    });
    expect(prepared).toMatchObject({
      granted: true,
      outcome: 'granted',
      reason: 'committed_recovery_claim'
    });
    expect(isAuthenticLocalPermit(prepared.permit, {
      deploymentNamespace: identity.deploymentNamespace,
      kueJobId: identity.kueJobId,
      ownerId: identity.ownerExecutionToken
    })).toBe(true);

    const persistedAfterPrepare = await Recovery.findOne(recoveryQuery(identity)).lean();
    expect(persistedAfterPrepare).toMatchObject({ status: 'armed', version: 1 });
    expect(persistedAfterPrepare.permitMintedAt).toBeInstanceOf(Date);

    const gate = makeSimulatedSendGate();
    expect(gate.attempt(prepared, identity)).toBe(true);
    expect(gate.state.sendCount).toBe(1);
    expect(await Journal.countDocuments(recoveryQuery(identity))).toBe(1);
    expect(await Recovery.countDocuments(recoveryQuery(identity))).toBe(1);
  });

  test('hold before prepare denies the permit and sends nothing', async () => {
    const identity = makeIdentity(94003);

    await reserveLegacyReplayRecovery({ recoveryStore: Recovery, identity });
    const armed = await armLegacyReplayRecovery({
      recoveryStore: Recovery,
      journalStore: Journal,
      connection,
      identity,
      expectedVersion: 0
    });
    expect(armed).toMatchObject({ status: 'armed', version: 1 });

    const held = await holdLegacyReplayRecovery({
      recoveryStore: Recovery,
      identity,
      expectedVersion: 1
    });
    expect(held).toMatchObject({ status: 'held', held: true, version: 2 });

    const prepared = await prepareLegacyReplayRecoveryPermit({
      recoveryStore: Recovery,
      journalStore: Journal,
      connection,
      identity
    });
    expect(prepared).toMatchObject({
      granted: false,
      permit: null,
      reason: 'recovery_not_armed',
      status: 'held'
    });

    const persisted = await Recovery.findOne(recoveryQuery(identity)).lean();
    expect(persisted).toMatchObject({ status: 'held', version: 2, permitMintedAt: null });

    const gate = makeSimulatedSendGate();
    expect(gate.attempt(prepared, identity)).toBe(false);
    expect(gate.state.sendCount).toBe(0);
    expect(gate.state.frames).toHaveLength(0);
  });

  test('mint then no send: a second prepare cannot yield a second permit or send', async () => {
    const identity = makeIdentity(94004);

    await reserveLegacyReplayRecovery({ recoveryStore: Recovery, identity });
    await armLegacyReplayRecovery({
      recoveryStore: Recovery,
      journalStore: Journal,
      connection,
      identity,
      expectedVersion: 0
    });

    const first = await prepareLegacyReplayRecoveryPermit({
      recoveryStore: Recovery,
      journalStore: Journal,
      connection,
      identity
    });
    expect(first).toMatchObject({
      granted: true,
      outcome: 'granted',
      reason: 'committed_recovery_claim'
    });
    expect(isAuthenticLocalPermit(first.permit, {
      deploymentNamespace: identity.deploymentNamespace,
      kueJobId: identity.kueJobId,
      ownerId: identity.ownerExecutionToken
    })).toBe(true);

    // Intentionally discard the permit WITHOUT sending: the at-most-once mint means no later
    // prepare can re-issue a usable permit for this binding.
    const gate = makeSimulatedSendGate();
    expect(gate.state.sendCount).toBe(0);

    const second = await prepareLegacyReplayRecoveryPermit({
      recoveryStore: Recovery,
      journalStore: Journal,
      connection,
      identity
    });
    expect(second).toMatchObject({
      granted: false,
      outcome: 'denied_duplicate',
      reason: 'recovery_not_armed_or_already_minted',
      permit: null
    });
    expect(gate.attempt(second, identity)).toBe(false);
    expect(gate.state.sendCount).toBe(0);

    const persisted = await Recovery.findOne(recoveryQuery(identity)).lean();
    expect(persisted).toMatchObject({ status: 'armed', version: 1 });
    expect(persisted.permitMintedAt).toBeInstanceOf(Date);
    expect(await Journal.countDocuments(recoveryQuery(identity))).toBe(1);
    expect(await Recovery.countDocuments(recoveryQuery(identity))).toBe(1);
  });
});
