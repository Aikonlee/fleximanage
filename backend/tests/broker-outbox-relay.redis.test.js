/** @jest-environment node */
'use strict';

// Isolated scratch loopback Redis + real Kue integration test for Phase 2 no-PSK-in-Redis check.
// Skipped unless REDIS_OUTBOX_TEST_URL is explicitly set to a non-6379 loopback Redis URL.
const testRedisUrl = process.env.REDIS_OUTBOX_TEST_URL;
const {
  assertExplicitRedisTarget,
  relayPendingEnqueues
} = require('../broker/outboxRelay');

if (testRedisUrl) {
  assertExplicitRedisTarget(testRedisUrl, { requireIsolatedLoopback: true });
}

const CANARY_PSKS = {
  key1: 'aa11bb22cc33dd44ee55ff6677889900',
  key2: '11223344556677889900aabbccddeeff',
  key3: 'ffeeddccbbaa00998877665544332211',
  key4: '00998877665544332211ffeeddccbbaa'
};

let redis;
let kue;
let createDurableIntent;

if (testRedisUrl) {
  redis = require('redis');
  kue = require('kue');
  ({ createDurableIntent } = require('../broker/dispatchOutbox'));
}

function createInMemoryStore () {
  const docs = [];
  const matches = (doc, filter = {}) => {
    for (const [k, cond] of Object.entries(filter)) {
      if (k === '$and') {
        if (!cond.every((s) => matches(doc, s))) return false;
        continue;
      }
      if (k === '$or') {
        if (!cond.some((s) => matches(doc, s))) return false;
        continue;
      }
      const actual = doc[k];
      if (cond && typeof cond === 'object' && !(cond instanceof Date) && !Array.isArray(cond)) {
        if ('$in' in cond && !cond.$in.includes(actual)) return false;
        if ('$gt' in cond && !(actual > cond.$gt)) return false;
        if ('$lt' in cond && !(actual < cond.$lt)) return false;
        if ('$lte' in cond && (actual === null || actual === undefined || !(actual <= cond.$lte))) {
          return false;
        }
        if ('$ne' in cond && actual === cond.$ne) return false;
      } else if (actual !== cond) {
        return false;
      }
    }
    return true;
  };
  const applyUpdate = (doc, update = {}) => {
    if (update.$set) Object.assign(doc, update.$set);
    if (update.$inc) {
      for (const [k, v] of Object.entries(update.$inc)) doc[k] = (doc[k] || 0) + v;
    }
  };
  return {
    async create (doc) {
      const copy = { ...doc };
      docs.push(copy);
      return { ...copy };
    },
    async find (filter) {
      return docs.filter((d) => matches(d, filter)).map((d) => ({ ...d }));
    },
    async findOne (filter) {
      const f = docs.find((d) => matches(d, filter));
      return f ? { ...f } : null;
    },
    async findOneAndUpdate (filter, update) {
      const f = docs.find((d) => matches(d, filter));
      if (!f) return null;
      applyUpdate(f, update);
      return { ...f };
    },
    async updateOne (filter, update) {
      const f = docs.find((d) => matches(d, filter));
      if (!f) return { matchedCount: 0, modifiedCount: 0 };
      applyUpdate(f, update);
      return { matchedCount: 1, modifiedCount: 1 };
    },
    async updateMany (filter, update) {
      let n = 0;
      for (const d of docs) {
        if (matches(d, filter)) {
          applyUpdate(d, update);
          n++;
        }
      }
      return { matchedCount: n, modifiedCount: n };
    }
  };
}

const suite = testRedisUrl ? describe : describe.skip;

suite('Phase 2 isolated scratch Redis: real Kue payload contains zero PSKs', () => {
  const prefix = `scratchq_${process.pid}`;
  let queue;
  let inspector;

  beforeAll(async () => {
    inspector = redis.createClient({ url: testRedisUrl });
    await new Promise((resolve, reject) => {
      inspector.once('ready', resolve);
      inspector.once('error', reject);
    });
    queue = kue.createQueue({ prefix, redis: testRedisUrl });
  });

  afterAll(async () => {
    if (queue) {
      await new Promise((resolve) => queue.shutdown(1000, () => resolve()));
    }
    if (inspector) {
      await new Promise((resolve) => inspector.flushdb(() => resolve()));
      await new Promise((resolve) => inspector.quit(() => resolve()));
    }
  });

  test('relayed Kue job stored in real scratch Redis is metadata-only with zero PSKs', async () => {
    const store = createInMemoryStore();
    const orgId = '507f1f77bcf86cd799439001';
    const tunnelId = '507f1f77bcf86cd799439301';
    const machineId = '11111111-2222-3333-4444-555555555555';

    await createDurableIntent({
      store,
      org: orgId,
      entityType: 'tunnel',
      entityId: tunnelId,
      machineId,
      side: 'deviceA',
      opId: 'op-real-redis-1',
      revision: 1,
      action: 'reprovision',
      intent: { targetUsePrivateEndpoints: true }
    });

    const kueAdapter = {
      addJob (deviceId, username, org, message, response, opts = {}) {
        return new Promise((resolve, reject) => {
          const metadata = {
            target: deviceId,
            username,
            org,
            init: false,
            jobUpdated: false
          };
          const job = queue.create(deviceId, { message, response, metadata });
          if (opts.priority) job.priority(opts.priority);
          if (opts.attempts) job.attempts(opts.attempts);
          job.save((err) => (err ? reject(err) : resolve(job)));
        });
      }
    };

    const res = await relayPendingEnqueues({
      store,
      queue: kueAdapter,
      now: new Date()
    });
    expect(res.enqueued).toBe(1);

    const record = await store.findOne({ opId: 'op-real-redis-1', machineId });
    expect(record.status).toBe('queued');
    expect(record.kueJobId).toBeTruthy();

    // Inspect EVERY key stored in scratch Redis under prefix
    const keys = await new Promise((resolve, reject) => {
      inspector.keys(`${prefix}:*`, (err, list) => (err ? reject(err) : resolve(list || [])));
    });
    expect(keys.length).toBeGreaterThan(0);

    const dumps = [];
    for (const key of keys) {
      const type = await new Promise((resolve, reject) => {
        inspector.type(key, (err, t) => (err ? reject(err) : resolve(t)));
      });
      if (type === 'hash') {
        const val = await new Promise((resolve, reject) => {
          inspector.hgetall(key, (err, obj) => (err ? reject(err) : resolve(obj)));
        });
        dumps.push(JSON.stringify(val));
      } else if (type === 'string') {
        const val = await new Promise((resolve, reject) => {
          inspector.get(key, (err, s) => (err ? reject(err) : resolve(s)));
        });
        dumps.push(String(val));
      }
    }

    const fullDump = dumps.join('\n');
    expect(fullDump).toContain('op-real-redis-1');
    for (const psk of Object.values(CANARY_PSKS)) {
      expect(fullDump).not.toContain(psk);
    }
    expect(fullDump).not.toContain('crypto-key');
    expect(fullDump).not.toContain('integr-key');
    expect(fullDump).not.toContain('tunnelKeys');
    expect(fullDump).not.toContain('"tasks"');
  });
});
