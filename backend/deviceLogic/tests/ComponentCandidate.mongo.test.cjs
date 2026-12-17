'use strict';

const EXACT_URI = 'mongodb://127.0.0.1:27981/component_gate2_test?directConnection=true';

if (process.env.COMPONENT_GATE2_MONGO_URI !== EXACT_URI) {
    throw new Error(`COMPONENT_GATE2_MONGO_URI must exactly equal ${EXACT_URI}`);
}

const { randomUUID } = require('crypto');
const mongoose = require('mongoose');
const ComponentCandidateService = require('../ComponentCandidateService');

const collectionName = `componentCandidates_${randomUUID().replace(/-/g, '')}`;
let connection;
let Model;

beforeAll(async () => {
    connection = mongoose.createConnection(EXACT_URI, {
        serverSelectionTimeoutMS: 3000
    });
    await connection.asPromise();
    jest.doMock('../../mongoConns.js', () => () => ({
        getMainDB: () => ({
            models: connection.models,
            model: (name, schema) => connection.model(name, schema, collectionName)
        })
    }));
    Model = require('../../models/ComponentCandidate');
});

afterAll(async () => {
    try {
        if (Model) await Model.collection.drop();
    } finally {
        if (connection) await connection.close();
    }
});

test('persists a single winning lease and its audit across service instances', async () => {
    const allowed = randomUUID();
    const unauthorized = randomUUID();
    let now = new Date('2026-12-04T12:00:00Z');
    const verifier = async () => ({
        package: 'flexiwan-agent',
        component_version: '6.6.7-2',
        sha256: 'b0881bbe94f8eccd681c31fa1305d92a94ab11448e83d27aec8c2bfac55871d6',
        debUrl: 'https://deb.opensource-opennetworking.org/current/pool/main/f/flexiwan-agent/' +
            'b0881bbe94f8eccd681c31fa1305d92a94ab11448e83d27aec8c2bfac55871d6/flexiwan-agent_amd64.deb'
    });
    const options = { model: Model, verifier, clock: () => now };
    const first = new ComponentCandidateService(options);
    const second = new ComponentCandidateService(options);
    await first.register({ allowedDeviceUuids: [allowed], actor: 'registrar' });
    await first.schedule({ deviceUuid: allowed, scheduledAt: now, actor: 'scheduler' });
    await first.resume({ actor: 'operator' });

    const acquire = (service, actor, deviceUuid = allowed) =>
        service.acquireLease({ deviceUuid, actor, ttlMs: 1000 });

    await expect(second.schedule({
        deviceUuid: unauthorized, scheduledAt: now, actor: 'outsider'
    })).rejects.toThrow('not allowlisted');
    await expect(acquire(second, 'outsider', unauthorized)).rejects.toThrow('not allowlisted');

    // Hold both real database reads until each service has read the same revision.
    const originalFindById = Model.findById.bind(Model);
    let reads = 0;
    let releaseReads;
    const bothRead = new Promise(resolve => { releaseReads = resolve; });
    const findById = jest.spyOn(Model, 'findById').mockImplementation((...args) => ({
        async lean() {
            const state = await originalFindById(...args).lean();
            if (++reads === 2) releaseReads();
            await bothRead;
            return state;
        }
    }));
    let results;
    try {
        results = await Promise.allSettled([acquire(first, 'first'), acquire(second, 'second')]);
    } finally {
        findById.mockRestore();
    }
    const winnerIndex = results.findIndex(result => result.status === 'fulfilled');
    expect(winnerIndex).toBeGreaterThanOrEqual(0);
    const winner = results[winnerIndex].value;
    const winnerActor = ['first', 'second'][winnerIndex];
    expect(results[1 - winnerIndex]).toMatchObject({
        status: 'rejected', reason: { message: 'Candidate changed concurrently' }
    });
    expect(winner.dispatchAllowed).toBe(false);

    const persisted = () => Model.collection.findOne({ _id: 'component-candidate' });
    const state = await persisted();
    expect(state.revision).toBe(3);
    expect(state.lease.id).toBe(winner.lease.id);
    expect(state.audit).toEqual([
        { action: 'registered', actor: 'registrar', at: now },
        { action: 'scheduled', actor: 'scheduler', at: now, deviceUuid: allowed, scheduledAt: now },
        { action: 'resumed', actor: 'operator', at: now },
        { action: 'leased', actor: winnerActor, at: now, deviceUuid: allowed, leaseId: winner.lease.id }
    ]);

    now = winner.lease.expiresAt;
    await expect(second.releaseLease({
        deviceUuid: allowed, leaseId: winner.lease.id, actor: 'operator'
    })).rejects.toThrow('Lease is stale');
    const replacement = await acquire(second, 'replacement');
    expect(replacement.dispatchAllowed).toBe(false);
    expect(replacement.lease.id).not.toBe(winner.lease.id);
    const updated = await persisted();
    expect(updated.revision).toBe(4);
    expect(updated.lease.id).toBe(replacement.lease.id);
    expect(updated.audit).toEqual([...state.audit, {
        action: 'leased', actor: 'replacement', at: now,
        deviceUuid: allowed, leaseId: replacement.lease.id
    }]);
});
