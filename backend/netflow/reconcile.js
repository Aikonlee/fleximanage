const { isIPv4 } = require('net');
const { ACCEPTED_BUILDS, parseAdvertisement, isAcceptedBuild } = require('./acceptedBuilds');

const CONTRACT_VERSION = 1;
const MAX_LEASE_MS = 120000;
const TASK_TIMEOUT_MS = 10000;
const ERROR_CODES = Object.freeze({
  UNSUPPORTED: 'UNSUPPORTED',
  INVALID_CONFIG: 'INVALID_CONFIG',
  APPLY_FAILED: 'APPLY_FAILED',
  TIMEOUT: 'TIMEOUT',
  MISMATCH: 'MISMATCH'
});
const validRevision = revision => Number.isSafeInteger(revision) && revision > 0;
const destination = ['collectorIp', 'collectorPort', 'version'];

function normalize (advertisement) {
  return parseAdvertisement(advertisement?.netflow ? advertisement : { netflow: advertisement });
}

function accepted (ad, version, allowlist) {
  return ad && isAcceptedBuild({ agentBuild: ad.agentBuild, vppBuild: ad.vppBuild, version },
    allowlist);
}

function buildConfigurePayload (settings, advertisement, {
  now, leaseMs, allowlist = ACCEPTED_BUILDS
} = {}) {
  const ad = normalize(advertisement);
  const { revision, collectorIp, collectorPort, version } = settings || {};
  if (!ad?.versions.includes(version) || !accepted(ad, version, allowlist)) {
    return { errorCode: ERROR_CODES.UNSUPPORTED };
  }
  const start = now instanceof Date ? now.getTime() : now;
  const first = typeof collectorIp === 'string' && isIPv4(collectorIp)
    ? Number(collectorIp.split('.')[0])
    : 0;
  if (!validRevision(revision) || !first || first === 127 || first >= 224 ||
      !Number.isInteger(collectorPort) || collectorPort < 1 || collectorPort > 65535 ||
      !Number.isSafeInteger(start) || !Number.isInteger(leaseMs) ||
      leaseMs <= 0 || leaseMs > MAX_LEASE_MS || start + leaseMs <= 0 ||
      !Number.isFinite(new Date(start + leaseMs).getTime())) {
    return { errorCode: ERROR_CODES.INVALID_CONFIG };
  }
  return {
    contract: CONTRACT_VERSION,
    revision,
    enabled: true,
    collectorIp,
    collectorPort,
    version,
    leaseUntil: new Date(start + leaseMs).toISOString()
  };
}

function buildDisablePayload ({ revision }) {
  return {
    contract: CONTRACT_VERSION,
    revision,
    enabled: false,
    collectorIp: null,
    collectorPort: null,
    version: null,
    leaseUntil: null
  };
}

function jobPayload ({ orgId, deviceId, revision }) {
  return { orgId, deviceId, revision };
}

function readBackMatches (sent, actual) {
  if (!sent || !actual || sent.contract !== CONTRACT_VERSION || actual.contract !== sent.contract ||
      !validRevision(sent.revision) || actual.revision !== sent.revision ||
      actual.enabled !== sent.enabled || actual.leaseUntil !== sent.leaseUntil) return false;
  if (sent.enabled === false) return sent.leaseUntil === null;
  return sent.enabled === true && typeof sent.leaseUntil === 'string' &&
    destination.every(key => sent[key] != null && sent[key] === actual[key]);
}

function permitsReplay (previous, sent) {
  if (!previous || previous.revision < sent.revision) return true;
  if (previous.revision !== sent.revision || previous.enabled !== sent.enabled ||
      !destination.every(key => previous[key] === sent[key])) return false;
  if (!sent.enabled) return previous.leaseUntil === null;
  return previous.leaseUntil != null &&
    Date.parse(sent.leaseUntil) >= new Date(previous.leaseUntil).getTime();
}

function failureCode (failure) {
  const code = failure?.errorCode;
  return Object.values(ERROR_CODES).includes(code) ? code : ERROR_CODES.APPLY_FAILED;
}

const stale = Object.freeze({ state: 'stale', errorCode: null });

function createNetflowReconciler ({
  model, now = () => new Date(), sendTask, enqueue, leaseMs = 60000,
  taskTimeoutMs = TASK_TIMEOUT_MS, allowlist = ACCEPTED_BUILDS
}) {
  const running = new Map();

  async function task (name, payload) {
    let timer;
    try {
      const timeout = new Promise((resolve, reject) => {
        timer = setTimeout(() => reject(Object.assign(new Error('Task timed out'),
          { errorCode: ERROR_CODES.TIMEOUT })), taskTimeoutMs);
      });
      const reply = await Promise.race([sendTask(name, payload), timeout]);
      if (reply?.contract !== CONTRACT_VERSION || reply.revision !== payload.revision) {
        throw new Error('Invalid task response');
      }
      if (reply.ok !== true || reply.errorCode !== null) {
        throw Object.assign(new Error('Task failed'), {
          errorCode: failureCode(reply)
        });
      }
      return reply.actual;
    } finally {
      clearTimeout(timer);
    }
  }

  async function run (input) {
    const { orgId, deviceId, expiresAt } = input;
    const settings = await model.findOne({ org: orgId, device: deviceId });
    if (!settings) return { state: 'unconfigured', errorCode: null };
    const { _id, revision, enabled, state, appliedRevision, dispatched } = settings;
    if (enabled === false && state === 'applied' && appliedRevision === revision) {
      return { state, errorCode: null };
    }
    const write = fields => model.findOneAndUpdate({ _id, revision }, { $set: fields },
      { runValidators: true });
    async function fail (errorCode, state = 'error') {
      const result = { state, errorCode };
      return await write({ ...result, leaseUntil: null }) ? result : stale;
    }

    if (!validRevision(revision) || typeof enabled !== 'boolean') {
      return fail(ERROR_CODES.INVALID_CONFIG);
    }
    function supported () {
      if (expiresAt !== undefined && !(new Date(expiresAt).getTime() > Number(now()))) return false;
      const ad = normalize(input.advertisement);
      return enabled
        ? ad?.versions.includes(settings.version) && accepted(ad, settings.version, allowlist)
        : [5, 9, 10].some(version => accepted(ad, version, allowlist));
    }
    if (!supported()) return fail(ERROR_CODES.UNSUPPORTED, 'pending');
    const sent = enabled
      ? buildConfigurePayload(settings, input.advertisement, { now: now(), leaseMs, allowlist })
      : buildDisablePayload(settings);
    if (sent.errorCode) return fail(sent.errorCode);
    if (!permitsReplay(dispatched, sent)) return fail(ERROR_CODES.INVALID_CONFIG);

    try {
      await enqueue('netflow.reconcile', jobPayload({ orgId, deviceId, revision }));
      if (!supported()) return fail(ERROR_CODES.UNSUPPORTED, 'pending');
      const { contract, ...snapshot } = sent;
      if (!await write({ dispatched: snapshot, state: 'pending', leaseUntil: null })) return stale;
      const leaseValid = () => {
        const remaining = Date.parse(sent.leaseUntil) - Number(now());
        return remaining > 0 && remaining <= MAX_LEASE_MS;
      };
      if (!supported()) return fail(ERROR_CODES.UNSUPPORTED, 'pending');
      if (enabled && !leaseValid()) return fail(ERROR_CODES.INVALID_CONFIG);
      await task('netflow.configure', sent);
      const actual = await task('netflow.read', { contract, revision });
      if (!readBackMatches(sent, actual)) return fail(ERROR_CODES.MISMATCH);
      if (enabled && !leaseValid()) return fail(ERROR_CODES.TIMEOUT);
      const result = { state: 'applied', errorCode: null };
      // Store only verified fields, ignoring destination data returned on disable.
      return await write({
        ...result,
        observed: snapshot,
        appliedRevision: revision,
        checkedAt: now(),
        leaseUntil: sent.leaseUntil
      })
        ? result
        : stale;
    } catch (error) {
      return fail(failureCode(error));
    }
  }

  function reconcileDevice (input) {
    const key = String(input.deviceId);
    const previous = running.get(key) || Promise.resolve();
    const current = previous.then(() => run(input))
      .catch(error => ({ state: 'error', errorCode: failureCode(error) }))
      .finally(() => {
        if (running.get(key) === current) running.delete(key);
      });
    running.set(key, current);
    return current;
  }
  return { reconcileDevice };
}

module.exports = {
  CONTRACT_VERSION,
  MAX_LEASE_MS,
  TASK_TIMEOUT_MS,
  ERROR_CODES,
  buildConfigurePayload,
  buildDisablePayload,
  jobPayload,
  readBackMatches,
  createNetflowReconciler
};
