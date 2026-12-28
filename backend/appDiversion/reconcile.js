'use strict';

const { isDeepStrictEqual } = require('util');
const { ACCEPTED_BUILDS, parseAdvertisement, isAcceptedBuild } = require('./acceptedBuilds');

const CONTRACT_VERSION = 1;
const ERROR_CODES = Object.freeze({
  UNSUPPORTED: 'UNSUPPORTED',
  INVALID_CONFIG: 'INVALID_CONFIG',
  APPLY_FAILED: 'APPLY_FAILED',
  TIMEOUT: 'TIMEOUT',
  MISMATCH: 'MISMATCH'
});
const stale = Object.freeze({ state: 'stale', errorCode: null });
const disabled = Object.freeze({ state: 'disabled', errorCode: null });
const positive = n => Number.isSafeInteger(n) && n > 0;
const nonempty = s => typeof s === 'string' && s.trim().length > 0;
const invalid = Object.freeze({ errorCode: ERROR_CODES.INVALID_CONFIG });

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const exactKeys = (value, keys) => object(value) && Reflect.ownKeys(value).length === keys.length &&
  keys.every(key => Object.prototype.hasOwnProperty.call(value, key));
const byId = (a, b) => a.id.localeCompare(b.id);

function wireMatch (match) {
  if (!object(match) || !object(match.ports)) return;
  const { protocol, ports: { from, to }, source, destination, interfaceMark } = match;
  if (!['tcp', 'udp'].includes(protocol) || !positive(from) || !positive(to) ||
      from > to || to > 65535 || (!nonempty(source) && !nonempty(destination))) return;
  const result = { protocol, ports: { from, to } };
  for (const key of ['source', 'destination']) {
    if (!(key in match)) continue;
    if (!nonempty(match[key])) return;
    result[key] = match[key];
  }
  if ('interfaceMark' in match) {
    if (!positive(interfaceMark) || interfaceMark > 4294967295) return;
    result.interfaceMark = interfaceMark;
  }
  return result;
}

function wireEgress ({ egress, device }, tunnels) {
  if (!object(egress)) return;
  const { kind, devId, tunnel, side } = egress;
  if (kind === 'underlay' && exactKeys(egress, ['kind'])) return { kind };
  if (kind === 'interface' && exactKeys(egress, ['kind', 'key', 'devId']) &&
      nonempty(devId) && egress.key === devId.replace(/\./g, ':')) return { kind, devId };
  if (kind !== 'tunnel' || !exactKeys(egress, ['kind', 'tunnel', 'side']) ||
      !['A', 'B'].includes(side) || !nonempty(String(device ?? '')) ||
      !nonempty(String(tunnel ?? ''))) return;
  const id = String(tunnel);
  const doc = tunnels instanceof Map ? tunnels.get(id) : tunnels?.[id];
  const localDevId = doc?.['devId' + side];
  if (!Number.isInteger(doc?.num) || doc.num <= 0 || !nonempty(localDevId) ||
      String(doc['device' + side]) !== String(device)) return;
  return { kind, num: doc.num, side, devId: localDevId };
}

function buildReplacePayload ({
  rows, generation, tunnels = {}, contract = CONTRACT_VERSION
} = {}) {
  if (!positive(generation) || contract !== CONTRACT_VERSION || !Array.isArray(rows)) {
    return invalid;
  }
  const ids = new Set();
  const policies = [];
  for (const row of rows) {
    const id = String(row?._id ?? '');
    if (!nonempty(id) || ids.has(id) || row.enabled !== true || !positive(row.revision)) {
      return invalid;
    }
    ids.add(id);
    const { subject, revision } = row;
    if (!exactKeys(subject, ['kind', 'application', 'identifier']) ||
        typeof subject.application !== 'string' || !/^[a-f\d]{24}$/i.test(subject.application) ||
        subject.kind !== 'app' || !nonempty(subject.identifier)) return invalid;
    const match = wireMatch(row.match);
    const egress = wireEgress(row, tunnels);
    if (!match || !egress) return invalid;
    policies.push({
      id, revision, subject: { kind: 'app', identifier: subject.identifier }, match, egress
    });
  }
  return { contract, generation, policies: policies.sort(byId) };
}

function canonical (policies) {
  const ids = new Set();
  for (const policy of policies) {
    if (!object(policy) || !nonempty(policy.id) || ids.has(policy.id)) return null;
    ids.add(policy.id);
  }
  return [...policies].sort(byId).map(policy => JSON.stringify(policy, (key, value) =>
    object(value)
      ? Object.fromEntries(Object.keys(value).sort().map(k => [k, value[k]]))
      : value));
}

function readBackMatches (sent, actual) {
  if (!object(sent) || !object(actual) || sent.contract !== CONTRACT_VERSION ||
      actual.contract !== CONTRACT_VERSION || !positive(sent.generation) ||
      actual.generation !== sent.generation || !Array.isArray(sent.policies) ||
      !Array.isArray(actual.policies)) return false;
  const expected = canonical(sent.policies);
  return expected !== null && isDeepStrictEqual(expected, canonical(actual.policies));
}

const failureCode = err => Object.values(ERROR_CODES).includes(err?.errorCode)
  ? err.errorCode
  : ERROR_CODES.APPLY_FAILED;

function createAppDiversionReconciler ({
  generationModel, diversionModel, tunnelModel, deviceModel, now = () => new Date(),
  sendTask, enqueue,
  taskTimeoutMs = 10000, allowlist = ACCEPTED_BUILDS, isEnabled = () => false
}) {
  const running = new Map();

  async function task (name, payload) {
    let timer;
    try {
      const timeout = new Promise((resolve, reject) => {
        const error = Object.assign(new Error('Timeout'), { errorCode: ERROR_CODES.TIMEOUT });
        timer = setTimeout(() => reject(error), taskTimeoutMs);
      });
      const reply = await Promise.race([sendTask(name, payload), timeout]);
      if (reply?.contract !== CONTRACT_VERSION || reply.generation !== payload.generation) {
        throw new Error('Invalid task response');
      }
      if (reply.ok !== true || reply.errorCode !== null) {
        throw Object.assign(new Error('Task failed'), { errorCode: failureCode(reply) });
      }
      return reply.actual;
    } finally {
      clearTimeout(timer);
    }
  }

  async function apply (sent) {
    if (isEnabled() !== true) return disabled;
    await task('app-diversion.replace', sent);
    if (isEnabled() !== true) return disabled;
    const { contract, generation } = sent;
    const actual = await task('app-diversion.read', { contract, generation });
    if (!readBackMatches(sent, actual)) {
      throw Object.assign(new Error('Read-back mismatch'), { errorCode: ERROR_CODES.MISMATCH });
    }
  }

  async function loadTunnels (rows, orgId, deviceId) {
    if (!Array.isArray(rows)) return null;
    const ids = [...new Set(rows.filter(row => row?.egress?.kind === 'tunnel')
      .map(row => String(row.egress.tunnel)))];
    if (!ids.length) return {};
    if (!tunnelModel || !deviceModel) return null;
    const docs = await tunnelModel.find({ _id: { $in: ids }, org: orgId }).lean();
    const device = await deviceModel.findOne({ _id: deviceId, org: orgId },
      'interfaces._id interfaces.devId').lean();
    if (!device) return null;
    function endpoint (doc, side) {
      const id = doc['interface' + side];
      if (id == null || String(doc['device' + side]) !== String(deviceId)) return;
      const iface = (device.interfaces || []).find(i => String(i._id) === String(id));
      if (nonempty(iface?.devId)) return iface.devId;
    }
    return Object.fromEntries(docs.map(doc => [String(doc._id), {
      ...doc, devIdA: endpoint(doc, 'A'), devIdB: endpoint(doc, 'B')
    }]));
  }

  async function prepare (rows, generation, orgId, deviceId) {
    const tunnels = await loadTunnels(rows, orgId, deviceId);
    if (!tunnels) return invalid;
    // Lean queries bypass the schema's ObjectId getter.
    const { Types } = require('mongoose');
    const normalized = rows.map(row => {
      const subject = row?.subject;
      if (!(subject?.application instanceof Types.ObjectId)) return row;
      return { ...row, subject: { ...subject, application: String(subject.application) } };
    });
    return buildReplacePayload({ rows: normalized, generation, tunnels });
  }

  async function run ({ orgId, deviceId, advertisement }) {
    if (isEnabled() !== true) return disabled;
    const scope = { org: orgId, device: deviceId };
    const record = await generationModel.findOne(scope);
    const rows = await diversionModel.find({ ...scope, enabled: true }).sort({ _id: 1 }).lean();
    if (!record) {
      if (rows.length) return { state: 'error', ...invalid };
      return { state: 'unconfigured', errorCode: null };
    }
    const { _id, generation, lastVerified } = record;
    if (generation <= 0 && !rows.length) {
      return { state: record.state, errorCode: record.errorCode ?? null };
    }
    const write = (fields, fence = generation) => generationModel.findOneAndUpdate(
      { _id, generation: fence }, { $set: fields }, { runValidators: true });
    async function fail (errorCode, state = 'error') {
      const result = { state, errorCode };
      return await write({ ...result, observed: null, rolledBack: null }) ? result : stale;
    }
    const ad = parseAdvertisement(advertisement?.appDiversion
      ? advertisement
      : { appDiversion: advertisement });
    const { agentBuild, linuxBuild, vppBuild } = ad || {};
    const tuple = { agentBuild, linuxBuild, vppBuild, identityKind: 'app' };
    if (!ad?.identityKinds.includes('app') || !isAcceptedBuild(tuple, allowlist)) {
      return fail(ERROR_CODES.UNSUPPORTED, 'pending');
    }
    const sent = await prepare(rows, generation, orgId, deviceId);
    if (sent.errorCode) return fail(sent.errorCode);
    if (isEnabled() !== true) return disabled;
    try {
      await enqueue('app-diversion.reconcile', {
        orgId: String(orgId), deviceId: String(deviceId), generation
      });
    } catch (err) {
      return fail(failureCode(err));
    }
    const current = await generationModel.findOne(scope);
    if (current?.generation !== generation || String(current._id) !== String(_id)) return stale;
    try {
      const stopped = await apply(sent);
      if (stopped) return stopped;
    } catch (err) {
      const errorCode = failureCode(err);
      if (!lastVerified || !positive(generation + 2)) return fail(errorCode);
      const result = { state: 'error', errorCode, rolledBack: false };
      // Reserve g+1 for restoration and g+2 for the next desired-state replay.
      const next = generation + 2;
      if (!await write({ ...result, observed: null, generation: next })) return stale;
      try {
        const rollback = await prepare(lastVerified.rows, generation + 1, orgId, deviceId);
        if (!rollback.errorCode) {
          const stopped = await apply(rollback);
          if (stopped) return stopped;
          result.rolledBack = true;
        }
      } catch {
        // Preserve the original failure independently of the rollback outcome.
      }
      return await write(result, next) ? result : stale;
    }
    const result = { state: 'applied', errorCode: null };
    const policies = sent.policies.map(({ id, revision }) => ({ id, revision })).sort(byId);
    return await write({
      ...result,
      observed: { generation, policies, checkedAt: now() },
      lastVerified: { sent, rows },
      rolledBack: null
    })
      ? result
      : stale;
  }

  function reconcileDevice (input) {
    const key = String(input.deviceId);
    const previous = running.get(key) || Promise.resolve();
    const current = previous.then(() => run(input))
      .catch(err => ({ state: 'error', errorCode: failureCode(err) }))
      .finally(() => {
        if (running.get(key) === current) running.delete(key);
      });
    running.set(key, current);
    return current;
  }
  return { reconcileDevice };
}

module.exports = {
  CONTRACT_VERSION, ERROR_CODES, buildReplacePayload, readBackMatches, createAppDiversionReconciler
};
