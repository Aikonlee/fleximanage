/** @jest-environment node */
'use strict';

// Gated isolated loopback Redis + real Kue integration test for Stage 2 Finding 1:
// - real Kue job persisted in scratch Redis with canary PSK in job.data
// - freshly reloaded Kue Job instances (`kue.Job.get(id)`) across simulated fresh workers
// - atomic narrow Redis hash field (`legacy_pre_send_attempts`) enforcement (max 3 retries)
// - zero full job.data rewrite (`job.save()` / `job.update()` never called, hash.data unchanged)
// - automatic cleanup when Kue removes the job
//
// Skipped offline unless REDIS_LEGACY_REPLAY_JOURNAL_TEST_URL is explicitly set to an isolated
// non-default loopback Redis URL (e.g. redis://127.0.0.1:6399).
const testRedisUrl = process.env.REDIS_LEGACY_REPLAY_JOURNAL_TEST_URL;
const { assertExplicitRedisTarget } = require('../broker/outboxRelay');

if (testRedisUrl) {
  assertExplicitRedisTarget(testRedisUrl, { requireIsolatedLoopback: true });
}

const CANARY_PSK = 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90';
const suite = testRedisUrl ? describe : describe.skip;

suite('Stage 2 isolated scratch Redis: real Kue reload bounded pre-send retry counter', () => {
  const prefix = `stage2_presend_${process.pid}`;
  const sentinelKey = `stage2_presend_unrelated_sentinel_${process.pid}`;
  let redis;
  let kue;
  let inspector;
  let queue;
  let legacyReplayJournal;
  let sentinelCreated = false;

  beforeAll(async () => {
    redis = require('redis');
    kue = require('kue');
    legacyReplayJournal = require('../broker/legacyReplayJournal');

    inspector = redis.createClient({ url: testRedisUrl });
    await new Promise((resolve, reject) => {
      inspector.once('ready', resolve);
      inspector.once('error', reject);
    });
    await new Promise((resolve, reject) => {
      inspector.set(sentinelKey, 'preserve', (err) => (err ? reject(err) : resolve()));
    });
    sentinelCreated = true;
    queue = kue.createQueue({ prefix, redis: testRedisUrl });
  });

  afterAll(async () => {
    if (legacyReplayJournal) {
      legacyReplayJournal.resetRuntime();
    }
    if (queue) {
      await new Promise((resolve) => queue.shutdown(1000, () => resolve()));
    }
    if (inspector) {
      try {
        let cursor = '0';
        const ownedKeys = [];
        do {
          const result = await new Promise((resolve, reject) => {
            inspector.scan(cursor, 'MATCH', `${prefix}:*`, 'COUNT', 100, (err, result) => (
              err
                ? reject(err)
                : resolve({ next: result[0], keys: result[1] })
            ));
          });
          cursor = result.next;
          ownedKeys.push(...result.keys);
        } while (cursor !== '0');

        for (const key of ownedKeys) {
          await new Promise((resolve, reject) => {
            inspector.del(key, (err) => (err ? reject(err) : resolve()));
          });
        }

        if (sentinelCreated) {
          const sentinel = await new Promise((resolve, reject) => {
            inspector.get(sentinelKey, (err, value) => (err ? reject(err) : resolve(value)));
          });
          expect(sentinel).toBe('preserve');
          await new Promise((resolve, reject) => {
            inspector.del(sentinelKey, (err) => (err ? reject(err) : resolve()));
          });
        }
      } finally {
        await new Promise((resolve, reject) => {
          inspector.quit((err) => (err ? reject(err) : resolve()));
        });
      }
    }
  });

  const reloadKueJob = (jobId) => new Promise((resolve, reject) => {
    kue.Job.get(jobId, (err, job) => (err ? reject(err) : resolve(job)));
  });

  const hget = (key, field) => new Promise((resolve, reject) => {
    inspector.hget(key, field, (err, val) => (err ? reject(err) : resolve(val)));
  });

  const hset = (key, field, value) => new Promise((resolve, reject) => {
    inspector.hset(key, field, value, (err, res) => (err ? reject(err) : resolve(res)));
  });

  const exists = (key) => new Promise((resolve, reject) => {
    inspector.exists(key, (err, value) => (err ? reject(err) : resolve(value)));
  });

  const createWorkerRedisClient = async () => {
    const client = redis.createClient({ url: testRedisUrl });
    await new Promise((resolve, reject) => {
      client.once('ready', resolve);
      client.once('error', reject);
    });
    client.getKey = (suffix) => `${prefix}:${suffix}`;
    return client;
  };

  const quitRedisClient = (client) => new Promise((resolve) => {
    if (!client) return resolve();
    client.quit(() => resolve());
  });

  const createCanaryKueJob = (deviceId = 'dev-stage2-redis-1') => new Promise((resolve, reject) => {
    const org = '507f1f77bcf86cd799439011';
    const job = queue
      .create(deviceId, {
        message: {
          tasks: [
            {
              entity: 'agent',
              message: 'remove-tunnel',
              params: { num: 1, 'crypto-key': CANARY_PSK }
            }
          ]
        },
        response: {
          method: 'tunnelEndpointReprovision',
          data: { tunnelId: '507f1f77bcf86cd799439022', org, machineId: deviceId }
        },
        metadata: { target: deviceId, org, username: 'admin' }
      })
      .attempts(1);
    job.save((err) => (err ? reject(err) : resolve(job)));
  });

  test(
    'enforces max 3 pre-send retries across real Kue Job.get reloads without rewriting job.data',
    async () => {
      const createdJob = await createCanaryKueJob('dev-stage2-redis-1');

      const jobId = String(createdJob.id);
      const jobKey = `${prefix}:job:${jobId}`;
      const originalRawData = await hget(jobKey, 'data');
      expect(originalRawData).toContain(CANARY_PSK);
      expect(await hget(jobKey, legacyReplayJournal.PRE_SEND_ATTEMPTS_HASH_FIELD)).toBeNull();

      // 3 pre-arm disconnects with freshly reloaded Kue Job objects
      for (let attempt = 1; attempt <= 3; attempt += 1) {
        const freshJob = await reloadKueJob(jobId);
        expect(freshJob.data.metadata.sendAttempts).toBeUndefined();

        const decision = await legacyReplayJournal.consumePreSendRetryAttempt({
          job: freshJob,
          kueJobId: freshJob.id,
          deploymentNamespace: `testing:${prefix}`,
          legacyInMemoryAttempts: freshJob.data.metadata.sendAttempts
        });
        expect(decision.allowed).toBe(true);
        expect(decision.exhausted).toBe(false);
        expect(decision.attempts).toBe(attempt);
        expect(decision.redisKey).toBe(jobKey);

        // Verify narrow counter persisted and hash.data untouched
        const persisted = await hget(jobKey, legacyReplayJournal.PRE_SEND_ATTEMPTS_HASH_FIELD);
        expect(persisted).toBe(String(attempt));
        expect(persisted).not.toContain(CANARY_PSK);
        expect(await hget(jobKey, 'data')).toBe(originalRawData);
      }

      // 4th disconnect on a freshly reloaded Kue Job object MUST be exhausted
      const fourthJob = await reloadKueJob(jobId);
      expect(fourthJob.data.metadata.sendAttempts).toBeUndefined();
      const fourthDecision = await legacyReplayJournal.consumePreSendRetryAttempt({
        job: fourthJob,
        kueJobId: fourthJob.id,
        deploymentNamespace: `testing:${prefix}`,
        legacyInMemoryAttempts: fourthJob.data.metadata.sendAttempts
      });
      expect(fourthDecision.allowed).toBe(false);
      expect(fourthDecision.exhausted).toBe(true);
      expect(fourthDecision.attempts).toBe(3);
      expect(await hget(jobKey, legacyReplayJournal.PRE_SEND_ATTEMPTS_HASH_FIELD)).toBe('3');
      expect(await hget(jobKey, 'data')).toBe(originalRawData);

      // Removing the Kue job cleans up the narrow counter field automatically
      await new Promise((resolve, reject) => {
        fourthJob.remove((err) => (err ? reject(err) : resolve()));
      });
      expect(await hget(jobKey, legacyReplayJournal.PRE_SEND_ATTEMPTS_HASH_FIELD)).toBeNull();
      await expect(legacyReplayJournal.consumePreSendRetryAttempt({
        job: fourthJob,
        kueJobId: jobId,
        deploymentNamespace: `testing:${prefix}`,
        legacyInMemoryAttempts: 0
      })).rejects.toMatchObject({
        code: 'PRE_SEND_RETRY_COUNTER_JOB_MISSING'
      });
      expect(await exists(jobKey)).toBeFalsy();
    }
  );

  test(
    'atomically caps concurrent workers on real Redis/Kue at count=2, count=0 burst, ' +
    'and migrated legacy seed without touching job.data',
    async () => {
      const workerClients = await Promise.all([
        createWorkerRedisClient(),
        createWorkerRedisClient(),
        createWorkerRedisClient(),
        createWorkerRedisClient(),
        createWorkerRedisClient(),
        createWorkerRedisClient()
      ]);

      try {
        // 1) Exact reviewer repro: count=2 with 2 concurrent workers on separate TCP connections.
        // Expected: strictly 1 allowed (2 -> 3), 1 denied (3), stored strictly '3' (never '4').
        const raceJob = await createCanaryKueJob('dev-stage2-redis-race-2');
        const raceJobId = String(raceJob.id);
        const raceJobKey = `${prefix}:job:${raceJobId}`;
        const raceRawData = await hget(raceJobKey, 'data');
        await hset(raceJobKey, legacyReplayJournal.PRE_SEND_ATTEMPTS_HASH_FIELD, '2');

        const [r1, r2] = await Promise.all([
          legacyReplayJournal.consumePreSendRetryAttempt({
            store: workerClients[0],
            kueJobId: raceJobId,
            deploymentNamespace: `testing:${prefix}`,
            legacyInMemoryAttempts: 0
          }),
          legacyReplayJournal.consumePreSendRetryAttempt({
            store: workerClients[1],
            kueJobId: raceJobId,
            deploymentNamespace: `testing:${prefix}`,
            legacyInMemoryAttempts: 0
          })
        ]);
        const allowedTwo = [r1, r2].filter((d) => d.allowed === true);
        const deniedTwo = [r1, r2].filter((d) => d.allowed === false);
        expect(allowedTwo).toHaveLength(1);
        expect(deniedTwo).toHaveLength(1);
        expect(allowedTwo[0]).toMatchObject({
          allowed: true,
          exhausted: false,
          previousAttempts: 2,
          attempts: 3,
          maxAttempts: 3,
          redisKey: raceJobKey
        });
        expect(deniedTwo[0]).toMatchObject({
          allowed: false,
          exhausted: true,
          previousAttempts: 3,
          attempts: 3,
          maxAttempts: 3,
          redisKey: raceJobKey
        });
        expect(await hget(raceJobKey, legacyReplayJournal.PRE_SEND_ATTEMPTS_HASH_FIELD)).toBe('3');
        expect(await hget(raceJobKey, 'data')).toBe(raceRawData);

        const identityClient = workerClients[0];
        const originalGetKey = identityClient.getKey;
        identityClient.getKey = () => raceJobKey;
        try {
          await expect(legacyReplayJournal.consumePreSendRetryAttempt({
            store: identityClient,
            kueJobId: String(Number(raceJobId) + 1),
            deploymentNamespace: `testing:${prefix}`,
            legacyInMemoryAttempts: 0
          })).rejects.toMatchObject({
            code: 'PRE_SEND_RETRY_COUNTER_JOB_IDENTITY'
          });
        } finally {
          identityClient.getKey = originalGetKey;
        }
        expect(await hget(raceJobKey, legacyReplayJournal.PRE_SEND_ATTEMPTS_HASH_FIELD)).toBe('3');

        // 2) Burst race from count=0 with 6 concurrent worker connections:
        // strictly 3 allowed (attempts 1, 2, 3), 3 denied (attempts 3), stored strictly '3'.
        const burstJob = await createCanaryKueJob('dev-stage2-redis-burst');
        const burstJobId = String(burstJob.id);
        const burstJobKey = `${prefix}:job:${burstJobId}`;
        const burstRawData = await hget(burstJobKey, 'data');

        const burstResults = await Promise.all(workerClients.map((client) => (
          legacyReplayJournal.consumePreSendRetryAttempt({
            store: client,
            kueJobId: burstJobId,
            deploymentNamespace: `testing:${prefix}`,
            legacyInMemoryAttempts: 0
          })
        )));
        const burstAllowed = burstResults.filter((d) => d.allowed === true);
        const burstDenied = burstResults.filter((d) => d.allowed === false);
        expect(burstAllowed).toHaveLength(3);
        expect(burstDenied).toHaveLength(3);
        expect(burstAllowed.map((d) => d.attempts).sort((a, b) => a - b)).toEqual([1, 2, 3]);
        expect(burstDenied.every((d) => d.exhausted === true && d.attempts === 3)).toBe(true);
        expect(await hget(burstJobKey, legacyReplayJournal.PRE_SEND_ATTEMPTS_HASH_FIELD)).toBe('3');
        expect(await hget(burstJobKey, 'data')).toBe(burstRawData);

        // 3) Migrated legacy seed concurrent race (counter absent, 4 workers pass seed=2):
        // strictly 1 allowed (2 -> 3), 3 denied (3), stored strictly '3', data untouched.
        const migratedJob = await createCanaryKueJob('dev-stage2-redis-migrated');
        const migratedJobId = String(migratedJob.id);
        const migratedJobKey = `${prefix}:job:${migratedJobId}`;
        const migratedRawData = await hget(migratedJobKey, 'data');

        const migratedResults = await Promise.all(workerClients.slice(0, 4).map((client) => (
          legacyReplayJournal.consumePreSendRetryAttempt({
            store: client,
            kueJobId: migratedJobId,
            deploymentNamespace: `testing:${prefix}`,
            legacyInMemoryAttempts: 2
          })
        )));
        const migratedAllowed = migratedResults.filter((d) => d.allowed === true);
        const migratedDenied = migratedResults.filter((d) => d.allowed === false);
        expect(migratedAllowed).toHaveLength(1);
        expect(migratedDenied).toHaveLength(3);
        expect(migratedAllowed[0]).toMatchObject({
          allowed: true,
          exhausted: false,
          previousAttempts: 2,
          attempts: 3,
          maxAttempts: 3
        });
        expect(migratedDenied.every((d) => d.exhausted === true && d.attempts === 3)).toBe(true);
        expect(
          await hget(migratedJobKey, legacyReplayJournal.PRE_SEND_ATTEMPTS_HASH_FIELD)
        ).toBe('3');
        expect(await hget(migratedJobKey, 'data')).toBe(migratedRawData);

        // 4) Corrupt persisted counter on real Redis fails closed without altering data.
        const corruptJob = await createCanaryKueJob('dev-stage2-redis-corrupt');
        const corruptJobId = String(corruptJob.id);
        const corruptJobKey = `${prefix}:job:${corruptJobId}`;
        const corruptRawData = await hget(corruptJobKey, 'data');
        await hset(corruptJobKey, legacyReplayJournal.PRE_SEND_ATTEMPTS_HASH_FIELD, 'not-a-num');

        await expect(legacyReplayJournal.consumePreSendRetryAttempt({
          store: workerClients[0],
          kueJobId: corruptJobId,
          deploymentNamespace: `testing:${prefix}`,
          legacyInMemoryAttempts: 0
        })).rejects.toMatchObject({
          code: 'PRE_SEND_RETRY_COUNTER_CORRUPT'
        });
        expect(
          await hget(corruptJobKey, legacyReplayJournal.PRE_SEND_ATTEMPTS_HASH_FIELD)
        ).toBe('not-a-num');
        expect(await hget(corruptJobKey, 'data')).toBe(corruptRawData);
      } finally {
        await Promise.all(workerClients.map(quitRedisClient));
      }
    }
  );
});
