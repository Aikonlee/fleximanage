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
  let redis;
  let kue;
  let inspector;
  let queue;
  let legacyReplayJournal;

  beforeAll(async () => {
    redis = require('redis');
    kue = require('kue');
    legacyReplayJournal = require('../broker/legacyReplayJournal');

    inspector = redis.createClient({ url: testRedisUrl });
    await new Promise((resolve, reject) => {
      inspector.once('ready', resolve);
      inspector.once('error', reject);
    });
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
      await new Promise((resolve) => inspector.flushdb(() => resolve()));
      await new Promise((resolve) => inspector.quit(() => resolve()));
    }
  });

  const reloadKueJob = (jobId) => new Promise((resolve, reject) => {
    kue.Job.get(jobId, (err, job) => (err ? reject(err) : resolve(job)));
  });

  const hget = (key, field) => new Promise((resolve, reject) => {
    inspector.hget(key, field, (err, val) => (err ? reject(err) : resolve(val)));
  });

  test(
    'enforces max 3 pre-send retries across real Kue Job.get reloads without rewriting job.data',
    async () => {
      const deviceId = 'dev-stage2-redis-1';
      const org = '507f1f77bcf86cd799439011';

      const createdJob = await new Promise((resolve, reject) => {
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
      expect(await hget(jobKey, 'data')).toBe(originalRawData);

      // Removing the Kue job cleans up the narrow counter field automatically
      await new Promise((resolve, reject) => {
        fourthJob.remove((err) => (err ? reject(err) : resolve()));
      });
      expect(await hget(jobKey, legacyReplayJournal.PRE_SEND_ATTEMPTS_HASH_FIELD)).toBeNull();
    }
  );
});
