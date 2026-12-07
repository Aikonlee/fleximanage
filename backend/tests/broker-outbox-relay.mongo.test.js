/** @jest-environment node */
'use strict';

// Isolated real MongoDB integration test for Phase 2 outbox unique indexes & CAS races.
// Skipped unless MONGO_OUTBOX_TEST_URL is explicitly set to an isolated loopback scratch DB.
const testUrl = process.env.MONGO_OUTBOX_TEST_URL;
const {
  assertExplicitMongoTarget,
  recoverExpiredDispatchLeases,
  relayPendingEnqueues
} = require('../broker/outboxRelay');

if (testUrl) {
  assertExplicitMongoTarget(testUrl, { requireIsolatedLoopback: true });
}

let connection;
let DeviceDispatchOutbox;
let createDurableIntent;
let claimForDispatch;

if (testUrl) {
  jest.doMock('../mongoConns', () => {
    const mongooseLib = require('mongoose');
    const isolated = mongooseLib.createConnection();
    return () => ({ getMainDB: () => isolated });
  });
  connection = require('../mongoConns')().getMainDB();
  DeviceDispatchOutbox = require('../models/deviceDispatchOutbox');
  ({ createDurableIntent } = require('../broker/dispatchOutbox'));
  ({ claimForDispatch } = require('../broker/preDispatchFence'));
}

const suite = testUrl ? describe : describe.skip;

suite('Phase 2 isolated MongoDB unique indexes & concurrent CAS', () => {
  const orgId = '507f1f77bcf86cd799439001';
  const tunnelId = '507f1f77bcf86cd799439301';
  const machineId = '11111111-2222-3333-4444-555555555555';

  beforeAll(async () => {
    await connection.openUri(testUrl, { serverSelectionTimeoutMS: 5000 });
    await connection.dropDatabase();
    await DeviceDispatchOutbox.syncIndexes();
  });

  beforeEach(async () => {
    await DeviceDispatchOutbox.deleteMany({});
  });

  afterAll(async () => {
    if (connection.readyState === 1) await connection.dropDatabase();
    await connection.close();
  });

  test('enforces unique indexes on (opId, machineId) and (entity, machineId, revision)',
    async () => {
      await createDurableIntent({
        store: DeviceDispatchOutbox,
        org: orgId,
        entityType: 'tunnel',
        entityId: tunnelId,
        machineId,
        opId: 'op-uniq-1',
        revision: 1,
        action: 'reprovision'
      });

      // Duplicate (opId, machineId) must fail with Mongo E11000
      await expect(createDurableIntent({
        store: DeviceDispatchOutbox,
        org: orgId,
        entityType: 'tunnel',
        entityId: tunnelId,
        machineId,
        opId: 'op-uniq-1',
        revision: 2,
        action: 'reprovision'
      })).rejects.toMatchObject({ code: 11000 });

      // Duplicate (entityType, entityId, machineId, revision) must fail with Mongo E11000
      await expect(createDurableIntent({
        store: DeviceDispatchOutbox,
        org: orgId,
        entityType: 'tunnel',
        entityId: tunnelId,
        machineId,
        opId: 'op-uniq-2',
        revision: 1,
        action: 'rollback'
      })).rejects.toMatchObject({ code: 11000 });
    });

  test('enforces real MongoDB CAS under concurrent relay, dispatch claim, and lease recovery',
    async () => {
      const t0 = new Date('2026-12-07T13:00:00.000Z');
      await createDurableIntent({
        store: DeviceDispatchOutbox,
        org: orgId,
        entityType: 'tunnel',
        entityId: tunnelId,
        machineId,
        opId: 'op-mongo-cas-1',
        revision: 1,
        action: 'reprovision',
        now: t0
      });

      let addJobCount = 0;
      const fakeQueue = {
        async addJob () {
          addJobCount += 1;
          await new Promise((resolve) => setTimeout(resolve, 20));
          return { id: String(addJobCount) };
        }
      };

      const [r1, r2] = await Promise.all([
        relayPendingEnqueues({ store: DeviceDispatchOutbox, queue: fakeQueue, now: t0 }),
        relayPendingEnqueues({ store: DeviceDispatchOutbox, queue: fakeQueue, now: t0 })
      ]);
      expect(r1.enqueued + r2.enqueued).toBe(1);
      expect(addJobCount).toBe(1);

      const fence = {
        version: 1,
        opId: 'op-mongo-cas-1',
        revision: 1,
        entityType: 'tunnel',
        entityId: tunnelId,
        machineId,
        side: 'single',
        action: 'reprovision'
      };
      const [c1, c2] = await Promise.all([
        claimForDispatch({
          outboxStore: DeviceDispatchOutbox,
          fence,
          dispatchLeaseMs: 10000,
          now: t0
        }),
        claimForDispatch({
          outboxStore: DeviceDispatchOutbox,
          fence,
          dispatchLeaseMs: 10000,
          now: t0
        })
      ]);
      expect(Number(c1.allowed) + Number(c2.allowed)).toBe(1);

      const tExpired = new Date(t0.getTime() + 15000);
      const [rec1, rec2] = await Promise.all([
        recoverExpiredDispatchLeases({ store: DeviceDispatchOutbox, now: tExpired }),
        recoverExpiredDispatchLeases({ store: DeviceDispatchOutbox, now: tExpired })
      ]);
      expect(rec1.recoveredAmbiguous + rec2.recoveredAmbiguous).toBe(1);

      const doc = await DeviceDispatchOutbox.findOne({ opId: 'op-mongo-cas-1', machineId }).lean();
      expect(doc.status).toBe('ambiguous');
      expect(doc.requiresSyncBarrier).toBe(true);
      expect(doc.dispatchToken).toBeNull();
    });
});
