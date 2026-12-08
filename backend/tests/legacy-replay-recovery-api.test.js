/** @jest-environment node */
'use strict';

const fs = require('fs');
const path = require('path');
const mongoose = require('mongoose');

const mockMongoConnsFactory = jest.fn(() => {
  throw new Error('Default mongoConns() MUST NOT be called in offline recovery API tests');
});
jest.mock('../mongoConns', () => mockMongoConnsFactory);

const {
  createLegacyReplayRecoveryModel
} = require('../models/legacyReplayRecovery');
const {
  createLegacyReplayJournalModel
} = require('../models/legacyReplayJournal');
const {
  armLegacyReplayRecovery,
  buildLegacyReplayRecoveryIdentity,
  ensureLegacyReplayRecoveryIndex,
  readLegacyReplayRecovery,
  reserveLegacyReplayRecovery,
  retireLegacyReplayRecovery,
  holdLegacyReplayRecovery
} = require('../broker/legacyReplayRecovery');
const {
  isAuthenticLocalPermit,
  mintLegacyReplayPermitForCommittedClaim
} = require('../broker/legacyReplayJournal');

const identity = Object.freeze({
  deploymentNamespace: 'test:deviceq',
  kueJobId: '4012',
  ownerExecutionToken: 'worker:execution-9',
  organizationId: 'org-17',
  tunnelId: 'tunnel-22',
  generation: 4,
  operationId: 'operation-3',
  action: 'reprovision',
  side: 'local',
  machineId: 'machine-5'
});

function makeIndexList (name) {
  return [
    { name: '_id_', key: { _id: 1 } },
    {
      name,
      key: { deploymentNamespace: 1, kueJobId: 1 },
      unique: true
    }
  ];
}

function makeQuery (result) {
  const query = {
    session: jest.fn(() => query),
    lean: jest.fn(() => query),
    exec: jest.fn(async () => result)
  };
  return query;
}

function makeHarness () {
  const connection = mongoose.createConnection();
  const session = {
    startTransaction: jest.fn(),
    commitTransaction: jest.fn(async () => {}),
    abortTransaction: jest.fn(async () => {}),
    endSession: jest.fn(async () => {}),
    inTransaction: jest.fn(() => true)
  };
  connection.startSession = jest.fn(async () => session);
  const Recovery = createLegacyReplayRecoveryModel(connection);
  const Journal = createLegacyReplayJournalModel(connection);
  Recovery.collection.indexes = jest.fn(async () =>
    makeIndexList('uniq_deploymentNamespace_kueJobId')
  );
  Journal.collection.indexes = jest.fn(async () =>
    makeIndexList('uniq_deploymentNamespace_kueJobId')
  );
  Journal.collection.insertOne = jest.fn(async () => ({ acknowledged: true }));
  const state = {
    ...identity,
    status: 'reserved',
    version: 0
  };
  Recovery.findOne = jest.fn((filter) => {
    const matches = Object.entries(filter).every(([key, value]) => state[key] === value);
    return makeQuery(matches ? { ...state } : null);
  });
  Recovery.findOneAndUpdate = jest.fn(async (filter, update, options) => {
    const matches = Object.entries(filter).every(([key, value]) => state[key] === value);
    if (!matches) return null;
    if (options.session) expect(options.session).toBe(session);
    Object.assign(state, update.$set);
    state.version += update.$inc.version;
    return { ...state };
  });
  return { connection, session, Recovery, Journal, state };
}

describe('Legacy Replay Recovery transaction API (offline)', () => {
  test('builds the recovery operation binding from a scoped legacy job response', () => {
    const job = {
      id: 4012,
      data: {
        response: {
          method: 'tunnelEndpointReprovision',
          data: {
            tunnelId: 'tunnel-22',
            org: 'org-17',
            num: 1,
            operationId: 'operation-3',
            tunnelGeneration: 4,
            action: 'reprovision',
            side: 'local',
            deviceId: 'machine-5',
            machineId: 'machine-5'
          }
        }
      }
    };

    const built = buildLegacyReplayRecoveryIdentity({
      job,
      deploymentNamespace: 'test:deviceq',
      ownerExecutionToken: 'worker:execution-9'
    });

    expect(built).toEqual(identity);
    expect(Object.isFrozen(built)).toBe(true);
  });

  test('rejects a job response that has no recovery operation binding', () => {
    let error = null;
    try {
      buildLegacyReplayRecoveryIdentity({
        job: { id: 4012, data: { response: { method: 'tunnelEndpointReprovision' } } },
        deploymentNamespace: 'test:deviceq',
        ownerExecutionToken: 'worker:execution-9'
      });
    } catch (err) {
      error = err;
    }
    expect(error).toMatchObject({ code: 'INVALID_RECOVERY_IDENTITY' });
  });

  test('mints a permit only once from a committed tombstone and armed recovery', async () => {
    const tombstone = {
      deploymentNamespace: 'test:deviceq',
      kueJobId: '4012',
      ownerId: 'worker:execution-9',
      status: 'claimed',
      schemaVersion: 1,
      createdAt: new Date(0)
    };
    const journalQuery = {
      read: jest.fn(() => journalQuery),
      readConcern: jest.fn(() => journalQuery),
      lean: jest.fn(async () => tombstone)
    };
    let recovery = { status: 'armed', permitMintedAt: null };
    const recoveryStore = {
      findOneAndUpdate: jest.fn(async (filter, update) => {
        if (
          filter.status !== recovery.status ||
          filter.permitMintedAt !== recovery.permitMintedAt
        ) {
          return null;
        }
        recovery = { ...recovery, permitMintedAt: update.$set.permitMintedAt };
        return { ...recovery };
      })
    };
    const options = {
      store: { findOne: jest.fn(() => journalQuery) },
      recoveryStore,
      deploymentNamespace: 'test:deviceq',
      kueJobId: '4012',
      ownerId: 'worker:execution-9',
      now: new Date(0)
    };

    const first = await mintLegacyReplayPermitForCommittedClaim(options);
    expect(first).toMatchObject({
      granted: true,
      outcome: 'granted',
      reason: 'committed_recovery_claim'
    });
    expect(isAuthenticLocalPermit(first.permit, {
      deploymentNamespace: 'test:deviceq',
      kueJobId: '4012',
      ownerId: 'worker:execution-9'
    })).toBe(true);
    expect(recoveryStore.findOneAndUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'armed',
        permitMintedAt: null
      }),
      { $set: { permitMintedAt: new Date(0) } },
      expect.objectContaining({
        writeConcern: { w: 'majority', j: true }
      })
    );

    const second = await mintLegacyReplayPermitForCommittedClaim(options);
    expect(second).toMatchObject({
      granted: false,
      outcome: 'denied_duplicate',
      reason: 'recovery_not_armed_or_already_minted',
      permit: null
    });
  });

  test('rejects journal and recovery stores on different connections before reading', async () => {
    const journalStore = {
      db: {},
      findOne: jest.fn()
    };
    const recoveryStore = {
      db: {},
      findOneAndUpdate: jest.fn()
    };

    await expect(mintLegacyReplayPermitForCommittedClaim({
      store: journalStore,
      recoveryStore,
      deploymentNamespace: 'test:deviceq',
      kueJobId: '4012',
      ownerId: 'worker:execution-9'
    })).rejects.toMatchObject({
      name: 'LegacyReplayJournalError',
      message: 'Recovery and journal models must share the same mainDB transaction connection',
      code: 'RECOVERY_CONNECTION_MISMATCH',
      status: 503,
      outcome: 'denied_unknown'
    });

    expect(journalStore.findOne).not.toHaveBeenCalled();
    expect(recoveryStore.findOneAndUpdate).not.toHaveBeenCalled();
  });

  test('does not mint when the journal tombstone is missing', async () => {
    const journalQuery = {
      read: jest.fn(() => journalQuery),
      readConcern: jest.fn(() => journalQuery),
      lean: jest.fn(async () => null)
    };
    const journalStore = { findOne: jest.fn(() => journalQuery) };
    const recoveryStore = { findOneAndUpdate: jest.fn() };

    const result = await mintLegacyReplayPermitForCommittedClaim({
      store: journalStore,
      recoveryStore,
      deploymentNamespace: 'test:deviceq',
      kueJobId: '4012',
      ownerId: 'worker:execution-9'
    });

    expect(result).toMatchObject({
      granted: false,
      reason: 'missing_journal_tombstone',
      permit: null
    });
    expect(recoveryStore.findOneAndUpdate).not.toHaveBeenCalled();
  });

  test('refuses to mint when the journal owner does not match', async () => {
    const tombstone = {
      deploymentNamespace: 'test:deviceq',
      kueJobId: '4012',
      ownerId: 'worker:other',
      status: 'claimed',
      schemaVersion: 1,
      createdAt: new Date(0)
    };
    const journalQuery = {
      read: jest.fn(() => journalQuery),
      readConcern: jest.fn(() => journalQuery),
      lean: jest.fn(async () => tombstone)
    };
    const recoveryStore = { findOneAndUpdate: jest.fn() };

    const result = await mintLegacyReplayPermitForCommittedClaim({
      store: { findOne: jest.fn(() => journalQuery) },
      recoveryStore,
      deploymentNamespace: 'test:deviceq',
      kueJobId: '4012',
      ownerId: 'worker:execution-9'
    });

    expect(result).toMatchObject({
      granted: false,
      reason: 'journal_owner_mismatch',
      permit: null
    });
    expect(recoveryStore.findOneAndUpdate).not.toHaveBeenCalled();
  });

  test('reserves durably and fails closed on a duplicate reservation', async () => {
    const Recovery = {
      db: { startSession: jest.fn() },
      collection: {
        indexes: jest.fn(async () =>
          makeIndexList('uniq_deploymentNamespace_kueJobId')
        )
      },
      create: jest.fn()
        .mockResolvedValueOnce([])
        .mockRejectedValueOnce(Object.assign(new Error('duplicate'), { code: 11000 }))
    };
    const now = new Date('2026-12-08T00:00:00.000Z');

    await expect(reserveLegacyReplayRecovery({ recoveryStore: Recovery, identity, now }))
      .resolves.toEqual({ status: 'reserved', version: 0, reserved: true });
    await expect(reserveLegacyReplayRecovery({ recoveryStore: Recovery, identity, now }))
      .resolves.toEqual({ status: 'duplicate', version: null, reserved: false });
    expect(Recovery.create.mock.calls[0][0][0]).toMatchObject({
      ...identity,
      status: 'reserved',
      version: 0,
      createdAt: now,
      updatedAt: now
    });
    expect(Recovery.create.mock.calls[0][1].writeConcern).toEqual({ w: 'majority', j: true });
  });

  test.each([
    ['stale owner token', { ...identity, ownerExecutionToken: 'worker:stale-token' }],
    ['operation identity mismatch', { ...identity, operationId: 'operation-other' }]
  ])('does not arm on %s', async (_label, suppliedIdentity) => {
    const { connection, session, Recovery, Journal } = makeHarness();
    Recovery.findOne.mockImplementation(() => makeQuery(null));

    const result = await armLegacyReplayRecovery({
      recoveryStore: Recovery,
      journalStore: Journal,
      connection,
      identity: suppliedIdentity,
      expectedVersion: 0
    });

    expect(result).toMatchObject({
      status: 'denied',
      armed: false,
      sendAllowed: false,
      reason: 'RECOVERY_RESERVATION_MISMATCH'
    });
    expect(Journal.collection.insertOne).not.toHaveBeenCalled();
    expect(session.abortTransaction).toHaveBeenCalledTimes(1);
  });

  test('a retired reservation fences a late arm claim', async () => {
    const { connection, session, Recovery, Journal, state } = makeHarness();
    const retired = await retireLegacyReplayRecovery({
      recoveryStore: Recovery,
      identity,
      expectedVersion: 0
    });
    expect(retired).toEqual({ status: 'retired', retired: true, version: 1 });
    expect(state.status).toBe('retired');
    expect(Recovery.findOneAndUpdate.mock.calls[0][2]).toMatchObject({
      writeConcern: { w: 'majority', j: true }
    });

    const result = await armLegacyReplayRecovery({
      recoveryStore: Recovery,
      journalStore: Journal,
      connection,
      identity,
      expectedVersion: 0
    });
    expect(result).toMatchObject({
      status: 'denied',
      armed: false,
      sendAllowed: false,
      reason: 'RECOVERY_RESERVATION_MISMATCH'
    });
    expect(Journal.collection.insertOne).not.toHaveBeenCalled();
    expect(session.abortTransaction).toHaveBeenCalledTimes(1);
  });

  test('holds only the exact unminted armed recovery with majority+j', async () => {
    const heldRecord = { ...identity, status: 'held', version: 3 };
    const recoveryStore = {
      collection: {
        indexes: jest.fn(async () =>
          makeIndexList('uniq_deploymentNamespace_kueJobId')
        )
      },
      findOneAndUpdate: jest.fn(async () => heldRecord)
    };

    const result = await holdLegacyReplayRecovery({
      recoveryStore,
      identity,
      expectedVersion: 2
    });

    expect(recoveryStore.findOneAndUpdate).toHaveBeenCalledWith(
      {
        ...identity,
        status: 'armed',
        permitMintedAt: null,
        version: 2
      },
      {
        $set: { status: 'held', disposition: 'manual_review' },
        $inc: { version: 1 }
      },
      {
        new: true,
        runValidators: true,
        writeConcern: { w: 'majority', j: true }
      }
    );
    expect(result).toEqual({
      status: 'held',
      held: true,
      version: 3,
      sendAllowed: false,
      integrationGate: 'STAGE2_RECOVERY_PERMIT_INTEGRATION_REQUIRED'
    });
  });

  test('denies a hold when the armed recovery compare-and-set does not match', async () => {
    const recoveryStore = {
      collection: {
        indexes: jest.fn(async () =>
          makeIndexList('uniq_deploymentNamespace_kueJobId')
        )
      },
      findOneAndUpdate: jest.fn(async () => null)
    };

    await expect(holdLegacyReplayRecovery({
      recoveryStore,
      identity,
      expectedVersion: 1
    })).resolves.toEqual({
      status: 'denied',
      held: false,
      reason: 'armed_hold_cas_failed'
    });
  });

  test('returns unknown without throwing when the hold write is uncertain', async () => {
    const recoveryStore = {
      collection: {
        indexes: jest.fn(async () =>
          makeIndexList('uniq_deploymentNamespace_kueJobId')
        )
      },
      findOneAndUpdate: jest.fn().mockRejectedValue(
        Object.assign(new Error('write concern acknowledgement lost'), {
          name: 'MongoWriteConcernError'
        })
      )
    };

    await expect(holdLegacyReplayRecovery({
      recoveryStore,
      identity,
      expectedVersion: 1
    })).resolves.toEqual({
      status: 'unknown',
      held: null,
      reason: 'hold_write_unknown'
    });
  });

  test('rejects an invalid hold expected version', async () => {
    await expect(holdLegacyReplayRecovery({
      recoveryStore: {},
      identity,
      expectedVersion: Number.MAX_SAFE_INTEGER
    })).rejects.toMatchObject({ code: 'INVALID_RECOVERY_VERSION' });
  });

  test('denies a duplicate tombstone claim without advancing the reservation', async () => {
    const { connection, session, Recovery, Journal } = makeHarness();
    Journal.collection.insertOne.mockRejectedValue(
      Object.assign(new Error('duplicate tombstone'), { code: 11000 })
    );

    const result = await armLegacyReplayRecovery({
      recoveryStore: Recovery,
      journalStore: Journal,
      connection,
      identity,
      expectedVersion: 0
    });

    expect(result).toEqual({
      status: 'duplicate',
      armed: false,
      sendAllowed: false,
      reason: 'duplicate_tombstone'
    });
    expect(Recovery.findOneAndUpdate).not.toHaveBeenCalled();
    expect(session.abortTransaction).toHaveBeenCalledTimes(1);
  });

  test('retries a lost commit acknowledgement on the same session and still grants no send permit',
    async () => {
      const { connection, session, Recovery, Journal } = makeHarness();
      const unknownCommit = Object.assign(new Error('commit reply lost'), {
        errorLabels: ['UnknownTransactionCommitResult']
      });
      session.commitTransaction
        .mockRejectedValueOnce(unknownCommit)
        .mockResolvedValueOnce();

      const result = await armLegacyReplayRecovery({
        recoveryStore: Recovery,
        journalStore: Journal,
        connection,
        identity,
        expectedVersion: 0
      });

      expect(session.commitTransaction).toHaveBeenCalledTimes(2);
      expect(session.startTransaction).toHaveBeenCalledWith({
        readPreference: 'primary',
        readConcern: { level: 'snapshot' },
        writeConcern: { w: 'majority', j: true }
      });
      expect(Journal.collection.insertOne).toHaveBeenCalledWith(
        expect.objectContaining({
          deploymentNamespace: identity.deploymentNamespace,
          kueJobId: identity.kueJobId,
          ownerId: identity.ownerExecutionToken,
          status: 'claimed'
        }),
        { session }
      );
      expect(Recovery.findOneAndUpdate.mock.calls[0][2].session).toBe(session);
      expect(Recovery.findOneAndUpdate.mock.calls[0][2]).not.toHaveProperty('writeConcern');
      expect(result).toEqual({
        status: 'armed',
        armed: true,
        version: 1,
        sendAllowed: false,
        integrationGate: 'STAGE2_RECOVERY_PERMIT_INTEGRATION_REQUIRED'
      });
      expect(result).not.toHaveProperty('permit');
      expect(result).not.toHaveProperty('sendPermit');
      expect(session.abortTransaction).not.toHaveBeenCalled();
    });

  test('returns an explicit unknown status when bounded same-session commit retries stay uncertain',
    async () => {
      const { connection, session, Recovery, Journal } = makeHarness();
      const unknownCommit = Object.assign(new Error('commit reply lost'), {
        errorLabels: ['UnknownTransactionCommitResult']
      });
      session.commitTransaction.mockRejectedValue(unknownCommit);

      const result = await armLegacyReplayRecovery({
        recoveryStore: Recovery,
        journalStore: Journal,
        connection,
        identity,
        expectedVersion: 0
      });

      expect(session.commitTransaction).toHaveBeenCalledTimes(5);
      expect(result).toMatchObject({
        status: 'unknown',
        armed: null,
        sendAllowed: false,
        reason: 'transaction_commit_unknown'
      });
      expect(result).not.toHaveProperty('permit');
      expect(session.abortTransaction).not.toHaveBeenCalled();
    });

  test('rejects stores on different connections and missing unique indexes', async () => {
    const { connection, Recovery, Journal } = makeHarness();
    const otherConnection = mongoose.createConnection();
    const OtherJournal = createLegacyReplayJournalModel(otherConnection);
    OtherJournal.collection.indexes = jest.fn(async () =>
      makeIndexList('uniq_deploymentNamespace_kueJobId')
    );
    await expect(armLegacyReplayRecovery({
      recoveryStore: Recovery,
      journalStore: OtherJournal,
      connection,
      identity,
      expectedVersion: 0
    })).rejects.toMatchObject({ code: 'RECOVERY_CONNECTION_MISMATCH' });

    Journal.collection.indexes.mockResolvedValue([{ name: '_id_', key: { _id: 1 } }]);
    await expect(armLegacyReplayRecovery({
      recoveryStore: Recovery,
      journalStore: Journal,
      connection,
      identity,
      expectedVersion: 0
    })).rejects.toMatchObject({ code: 'RECOVERY_UNIQUE_INDEX_MISSING' });
  });

  test('gates broker recovery permit integration behind its opt-in flag', () => {
    const files = [
      'expressserver.js',
      'broker/broker.js',
      'broker/outboxRelay.js',
      'websocket/Connections.js',
      'deviceLogic/sync.js',
      'deviceLogic/dispatcher.js'
    ].map((relative) => path.join(__dirname, '..', relative));
    const recoveryImportPatterns = [
      /require\(\s*['"][^'"]*legacyReplayRecovery(?:Permit)?['"]\s*\)/,
      /from\s*['"][^'"]*legacyReplayRecovery(?:Permit)?['"]/
    ];
    const brokerPath = path.join(__dirname, '..', 'broker', 'broker.js');
    const brokerSource = fs.readFileSync(brokerPath, 'utf8');
    const recoverySource = fs.readFileSync(
      path.join(__dirname, '..', 'broker', 'legacyReplayRecovery.js'),
      'utf8'
    );
    const permitSource = fs.readFileSync(
      path.join(__dirname, '..', 'broker', 'legacyReplayRecoveryPermit.js'),
      'utf8'
    );

    for (const file of files) {
      const source = fs.readFileSync(file, 'utf8');
      if (file === brokerPath) {
        expect(source).toMatch(
          new RegExp([
            'if\\s*\\(\\s*recoveryEnabled\\s*\\)\\s*\\{',
            '[\\s\\S]*?require\\([\'"]\\.\\/legacyReplayRecovery[\'"]\\)',
            '[\\s\\S]*?require\\([\'"]\\.\\/legacyReplayRecoveryPermit[\'"]\\)',
            '[\\s\\S]*?\\}\\s*else\\s*\\{[\\s\\S]*?acquireLegacyReplayPermit'
          ].join(''))
        );
        continue;
      }
      expect({
        file: path.relative(path.join(__dirname, '..'), file),
        wired: recoveryImportPatterns.some((pattern) => pattern.test(source))
      }).toEqual({
        file: path.relative(path.join(__dirname, '..'), file),
        wired: false
      });
    }

    expect(brokerSource).toMatch(
      new RegExp([
        'journalEnabled\\s*&&\\s*configs\\.get\\(',
        '[\'"]brokerLegacyReplayRecoveryEnabled[\'"],\\s*[\'"]boolean[\'"]\\)',
        '\\s*===\\s*true'
      ].join(''))
    );
    expect(brokerSource).toMatch(/prepareLegacyReplayRecoveryPermit\(\{\s*identity\s*\}\)/);
    expect(recoverySource).not.toMatch(/job\.save\s*\(/);
    expect(recoverySource).not.toMatch(/job\.data\s*=[^=]/);
    expect(recoverySource).not.toMatch(/job\.data\.[A-Za-z0-9_]+\s*=[^=]/);
    expect(permitSource).not.toMatch(/job\.save\s*\(/);
    expect(permitSource).not.toMatch(/job\.data\s*=[^=]/);
  });

  test('reads only the recovery projection and never authorizes a send', async () => {
    const query = {
      select: jest.fn(() => query),
      lean: jest.fn(async () => ({
        status: 'reserved',
        version: 0,
        disposition: 'unresolved',
        cleanupProgress: 'not_started',
        schemaVersion: 1,
        updatedAt: new Date(0)
      }))
    };
    const findOne = jest.fn(() => query);

    const result = await readLegacyReplayRecovery({ recoveryStore: { findOne }, identity });

    expect(findOne).toHaveBeenCalledWith(identity);
    expect(query.select).toHaveBeenCalledWith(
      'status version disposition cleanupProgress schemaVersion updatedAt'
    );
    expect(result).toEqual({
      found: true,
      status: 'reserved',
      version: 0,
      disposition: 'unresolved',
      cleanupProgress: 'not_started',
      sendAllowed: false,
      integrationGate: 'STAGE2_RECOVERY_PERMIT_INTEGRATION_REQUIRED'
    });
  });

  test('returns an explicit not-found projection without a send permission', async () => {
    const query = {
      select: jest.fn(() => query),
      lean: jest.fn(async () => null)
    };
    const findOne = jest.fn(() => query);

    const result = await readLegacyReplayRecovery({ recoveryStore: { findOne }, identity });

    expect(result.found).toBe(false);
    expect(result.status).toBeNull();
    expect(result.version).toBeNull();
    expect(result.disposition).toBeNull();
    expect(result.cleanupProgress).toBeNull();
    expect(result.sendAllowed).toBe(false);
    expect(result.integrationGate).toBe('STAGE2_RECOVERY_PERMIT_INTEGRATION_REQUIRED');
  });

  test('ensures the recovery unique index with explicit majority+j and verifies it', async () => {
    const indexName = 'uniq_deploymentNamespace_kueJobId';
    const createIndex = jest.fn(async () => indexName);
    const indexes = jest.fn(async () => [
      { name: '_id_', key: { _id: 1 } },
      {
        name: indexName,
        key: { deploymentNamespace: 1, kueJobId: 1 },
        unique: true,
        sparse: false
      }
    ]);
    const result = await ensureLegacyReplayRecoveryIndex({
      recoveryStore: {
        collection: { createIndex, indexes }
      }
    });

    expect(createIndex).toHaveBeenCalledWith(
      { deploymentNamespace: 1, kueJobId: 1 },
      expect.objectContaining({
        name: indexName,
        unique: true,
        sparse: false,
        writeConcern: { w: 'majority', j: true }
      })
    );
    expect(result).toEqual({ indexName, verified: true });
  });

  test('fails closed when recovery index creation or verification fails', async () => {
    const indexName = 'uniq_deploymentNamespace_kueJobId';
    const createIndex = jest.fn(async () => indexName);
    const indexes = jest.fn(async () => [
      {
        name: indexName,
        key: { deploymentNamespace: 1, kueJobId: 1 },
        unique: true,
        expireAfterSeconds: 3600
      }
    ]);

    await expect(ensureLegacyReplayRecoveryIndex({
      recoveryStore: { collection: { createIndex, indexes } }
    })).rejects.toMatchObject({ code: 'RECOVERY_TTL_INDEX_FORBIDDEN' });
    expect(createIndex).toHaveBeenCalledTimes(1);

    const failingCreateIndex = jest.fn(async () => {
      throw new Error('simulated index creation failure');
    });
    await expect(ensureLegacyReplayRecoveryIndex({
      recoveryStore: { collection: { createIndex: failingCreateIndex, indexes } }
    })).rejects.toMatchObject({ code: 'RECOVERY_INDEX_CREATE_FAILED' });
  });
});
