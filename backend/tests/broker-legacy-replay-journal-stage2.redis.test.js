/** @jest-environment node */
'use strict';

const { randomUUID } = require('crypto');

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
  const runId = randomUUID();
  const prefix = `stage2_presend_${runId}`;
  const sentinelKey = `stage2_presend_unrelated_sentinel_${runId}`;
  const sentinelValue = `preserve_${randomUUID()}`;
  const collisionValue = `foreign_${randomUUID()}`;
  const foreignLogKey = `${prefix}:job:foreign-log-sentinel:log`;
  const foreignLogValue = `foreign_${randomUUID()}`;
  const runPrefixForeignKey = `${prefix}:job:foreign-sentinel`;
  const runPrefixForeignValue = `foreign_${randomUUID()}`;
  const deploymentNamespace = 'testing:stage2-presend';
  let redis;
  let kue;
  let inspector;
  let fixtureClient;
  let queue;
  let legacyReplayJournal;
  let collisionClaimResult;
  let foreignLogCreated = false;
  let runPrefixForeignCreated = false;
  const attemptedJobs = new Map();

  const setIfAbsent = (client, key, value) => new Promise((resolve, reject) => {
    client.set(key, value, 'NX', (err, result) => (
      err ? reject(err) : resolve(result)
    ));
  });

  const removeJob = async (job) => {
    const logKey = `${prefix}:job:${job.id}:log`;
    if (await exists(logKey)) {
      throw new Error(`Refusing to remove Kue job with an existing log key: ${logKey}`);
    }
    await new Promise((resolve, reject) => {
      job.remove((err) => (err ? reject(err) : resolve()));
    });
    attemptedJobs.delete(job);
  };

  const captureJobIdentity = (record) => {
    if (record.job.id === undefined || record.job.id === null) return;
    record.jobId = String(record.job.id);
    record.jobKey = `${prefix}:job:${record.jobId}`;
    record.ownedKeys = [record.jobKey];
  };

  const cleanupAttemptedJob = async (record) => {
    captureJobIdentity(record);
    if (!record.jobKey) {
      attemptedJobs.delete(record.job);
      return;
    }

    const rawData = await hget(record.jobKey, 'data');
    if (rawData === null) {
      if (await exists(record.jobKey)) {
        throw new Error(`Cannot prove ownership of attempted Kue job key: ${record.jobKey}`);
      }
      attemptedJobs.delete(record.job);
      return;
    }

    let data;
    try {
      data = JSON.parse(rawData);
    } catch {
      throw new Error(`Cannot parse ownership data for attempted Kue job key: ${record.jobKey}`);
    }
    if (data?.metadata?.cleanupOwner !== runId) {
      throw new Error(`Cannot prove ownership of attempted Kue job key: ${record.jobKey}`);
    }
    await removeJob(record.job);
  };

  beforeAll(async () => {
    redis = require('redis');
    kue = require('kue');
    legacyReplayJournal = require('../broker/legacyReplayJournal');

    inspector = redis.createClient({ url: testRedisUrl });
    await new Promise((resolve, reject) => {
      inspector.once('ready', resolve);
      inspector.once('error', reject);
    });
    inspector.getKey = (suffix) => `${prefix}:${suffix}`;
    fixtureClient = redis.createClient({ url: testRedisUrl });
    await new Promise((resolve, reject) => {
      fixtureClient.once('ready', resolve);
      fixtureClient.once('error', reject);
    });
    const foreignCollisionSet = await setIfAbsent(fixtureClient, sentinelKey, collisionValue);
    if (foreignCollisionSet !== 'OK') {
      throw new Error(`Could not prepopulate isolated Redis collision sentinel: ${sentinelKey}`);
    }
    await new Promise((resolve, reject) => {
      fixtureClient.quit((err) => (err ? reject(err) : resolve()));
    });
    fixtureClient = null;
    collisionClaimResult = await setIfAbsent(inspector, sentinelKey, sentinelValue);
    queue = kue.createQueue({ prefix, redis: testRedisUrl });
  });

  afterAll(async () => {
    if (legacyReplayJournal) {
      legacyReplayJournal.resetRuntime();
    }
    const cleanupErrors = [];
    if (queue) {
      const cleanupRecords = [...attemptedJobs.values()];
      const removals = await Promise.all(cleanupRecords.map(async (record) => {
        try {
          await cleanupAttemptedJob(record);
          return null;
        } catch (err) {
          return err;
        }
      }));
      cleanupErrors.push(...removals.filter(Boolean));
      try {
        await new Promise((resolve, reject) => queue.shutdown(1000, (err) => (
          err ? reject(err) : resolve()
        )));
      } catch (err) {
        cleanupErrors.push(err);
      }
      for (const record of cleanupRecords) {
        for (const key of record.ownedKeys) {
          try {
            if (await exists(key)) {
              cleanupErrors.push(new Error(`Owned Kue job key remains after cleanup: ${key}`));
            }
          } catch (err) {
            cleanupErrors.push(err);
          }
        }
      }
    }
    if (fixtureClient) {
      try {
        await new Promise((resolve, reject) => {
          fixtureClient.quit((err) => (err ? reject(err) : resolve()));
        });
      } catch (err) {
        cleanupErrors.push(err);
      }
    }
    if (inspector) {
      try {
        const collisionSentinel = await new Promise((resolve, reject) => {
          inspector.get(sentinelKey, (err, value) => (err ? reject(err) : resolve(value)));
        });
        if (collisionSentinel !== collisionValue) {
          throw new Error(`Foreign Redis collision sentinel changed: ${sentinelKey}`);
        }
        if (foreignLogCreated) {
          const foreignLog = await new Promise((resolve, reject) => {
            inspector.get(foreignLogKey, (err, value) => (
              err ? reject(err) : resolve(value)
            ));
          });
          if (foreignLog !== foreignLogValue) {
            throw new Error(`Foreign Kue log key changed: ${foreignLogKey}`);
          }
        }
        if (runPrefixForeignCreated) {
          const runPrefixSentinel = await new Promise((resolve, reject) => {
            inspector.get(runPrefixForeignKey, (err, value) => (
              err ? reject(err) : resolve(value)
            ));
          });
          if (runPrefixSentinel !== runPrefixForeignValue) {
            throw new Error(`Foreign Redis run-prefix sentinel changed: ${runPrefixForeignKey}`);
          }
        }
      } catch (err) {
        cleanupErrors.push(err);
      } finally {
        try {
          await new Promise((resolve, reject) => {
            inspector.quit((err) => (err ? reject(err) : resolve()));
          });
        } catch (err) {
          cleanupErrors.push(err);
        }
      }
    }
    if (cleanupErrors.length) {
      throw new AggregateError(cleanupErrors, 'Isolated Redis test cleanup failed');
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

  const hdel = (key, field) => new Promise((resolve, reject) => {
    inspector.hdel(key, field, (err, res) => (err ? reject(err) : resolve(res)));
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

  const createCanaryKueJob = (
    deviceId = 'dev-stage2-redis-1',
    { failAfterPartialSave = false, onAttempt } = {}
  ) => new Promise((resolve, reject) => {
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
        metadata: { target: deviceId, org, username: 'admin', cleanupOwner: runId }
      })
      .attempts(1);
    const record = { job, jobId: null, jobKey: null, ownedKeys: [] };
    attemptedJobs.set(job, record);
    captureJobIdentity(record);
    if (onAttempt) onAttempt(record);
    job.save(async (err) => {
      captureJobIdentity(record);
      if (err) return reject(err);
      if (failAfterPartialSave) {
        try {
          const removed = await hdel(record.jobKey, 'priority');
          if (removed !== 1) {
            throw new Error(`Could not inject partial Kue save failure for ${record.jobKey}`);
          }
          return reject(new Error('Injected Kue save failure after partial persistence'));
        } catch (saveError) {
          return reject(saveError);
        }
      }
      return resolve(job);
    });
  });

  test('does not claim or clean up a pre-existing collision sentinel', async () => {
    expect(collisionClaimResult).toBeNull();
    const collisionSentinel = await new Promise((resolve, reject) => {
      inspector.get(sentinelKey, (err, value) => (err ? reject(err) : resolve(value)));
    });
    expect(collisionSentinel).toBe(collisionValue);
  });

  test('refuses to remove a Kue job when its foreign log key already exists', async () => {
    const foreignSet = await setIfAbsent(inspector, foreignLogKey, foreignLogValue);
    expect(foreignSet).toBe('OK');
    foreignLogCreated = true;
    const remove = jest.fn((callback) => callback());

    await expect(removeJob({ id: 'foreign-log-sentinel', remove })).rejects.toThrow(
      `Refusing to remove Kue job with an existing log key: ${foreignLogKey}`
    );
    expect(remove).not.toHaveBeenCalled();
    const foreignLog = await new Promise((resolve, reject) => {
      inspector.get(foreignLogKey, (err, value) => (err ? reject(err) : resolve(value)));
    });
    expect(foreignLog).toBe(foreignLogValue);
  });

  test(
    'cleans an attempted partial Kue save without deleting foreign run-prefix keys',
    async () => {
      const foreignSet = await setIfAbsent(inspector, runPrefixForeignKey, runPrefixForeignValue);
      expect(foreignSet).toBe('OK');
      runPrefixForeignCreated = true;

      let failedRecord;
      await expect(createCanaryKueJob('dev-stage2-redis-partial-save', {
        failAfterPartialSave: true,
        onAttempt: (record) => { failedRecord = record; }
      })).rejects.toThrow('Injected Kue save failure after partial persistence');

      expect(failedRecord.jobId).toBeTruthy();
      expect(failedRecord.ownedKeys).toEqual([`${prefix}:job:${failedRecord.jobId}`]);
      expect(await hget(failedRecord.jobKey, 'data')).toContain(runId);
      expect(await hget(failedRecord.jobKey, 'priority')).toBeNull();

      const foreignValue = await new Promise((resolve, reject) => {
        inspector.get(runPrefixForeignKey, (err, value) => (err ? reject(err) : resolve(value)));
      });
      expect(foreignValue).toBe(runPrefixForeignValue);
    }
  );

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
          store: inspector,
          job: freshJob,
          kueJobId: freshJob.id,
          deploymentNamespace,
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
        store: inspector,
        job: fourthJob,
        kueJobId: fourthJob.id,
        deploymentNamespace,
        legacyInMemoryAttempts: fourthJob.data.metadata.sendAttempts
      });
      expect(fourthDecision.allowed).toBe(false);
      expect(fourthDecision.exhausted).toBe(true);
      expect(fourthDecision.attempts).toBe(3);
      expect(await hget(jobKey, legacyReplayJournal.PRE_SEND_ATTEMPTS_HASH_FIELD)).toBe('3');
      expect(await hget(jobKey, 'data')).toBe(originalRawData);

      // Removing the Kue job cleans up the narrow counter field automatically
      await removeJob(fourthJob);
      expect(await hget(jobKey, legacyReplayJournal.PRE_SEND_ATTEMPTS_HASH_FIELD)).toBeNull();
      await expect(legacyReplayJournal.consumePreSendRetryAttempt({
        store: inspector,
        job: fourthJob,
        kueJobId: jobId,
        deploymentNamespace,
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
            deploymentNamespace,
            legacyInMemoryAttempts: 0
          }),
          legacyReplayJournal.consumePreSendRetryAttempt({
            store: workerClients[1],
            kueJobId: raceJobId,
            deploymentNamespace,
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
            deploymentNamespace,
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
            deploymentNamespace,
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
            deploymentNamespace,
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
          deploymentNamespace,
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
