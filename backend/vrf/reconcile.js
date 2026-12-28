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

function buildReplacePayload ({ rows, generation, contract = CONTRACT_VERSION } = {}) {
  if (!positive(generation) || contract !== CONTRACT_VERSION || !Array.isArray(rows)) {
    return invalid;
  }
  const tables = new Map();
  const ids = new Set();
  for (const row of rows) {
    if (row?._id == null || tables.has(String(row._id)) || !nonempty(row.name) ||
        !positive(row.revision) || !Number.isInteger(row.vrfId) || row.vrfId < 1000 ||
        row.vrfId > 65535 || ids.has(row.vrfId)) return invalid;
    tables.set(String(row._id), row.vrfId);
    ids.add(row.vrfId);
  }
  const vrfs = [];
  for (const row of [...rows].sort((a, b) => String(a._id).localeCompare(String(b._id)))) {
    const {
      name, vrfId, revision, interfaces = [], subInterfaces = [], routes = [],
      exports = [], tunnels = [], policies = []
    } = row;
    if (![interfaces, subInterfaces, routes, exports, tunnels, policies].every(Array.isArray) ||
        tunnels.length || policies.length || !interfaces.every(nonempty)) return invalid;
    const members = interfaces.map(devId => ({ devId }));
    for (const devId of subInterfaces) {
      // Provisional reconstruction. Revalidate against live inventory before real dispatch.
      if (!nonempty(devId)) return invalid;
      const split = devId.lastIndexOf(':');
      const vlanTag = devId.slice(split + 1);
      if (split < 1 || !/^\d+$/.test(vlanTag)) return invalid;
      members.push({ devId, parentDevId: devId.slice(0, split), vlanTag });
    }
    if (exports.some(e => !e || !tables.has(String(e.to)) || !nonempty(e.prefix)) ||
        routes.some(r => !nonempty(r?.interface) || !nonempty(r.destination) ||
          !nonempty(r.gateway) || !Number.isInteger(r.metric))) return invalid;
    vrfs.push({
      name,
      vrfId,
      revision,
      members,
      routes: routes.map(({ destination, gateway, interface: devId, metric }) =>
        ({ destination, gateway, devId, metric })),
      exports: exports.map(({ to, prefix }) => ({ to: tables.get(String(to)), prefix })),
      tunnels: [],
      policies: []
    });
  }
  return { contract, generation, vrfs };
}

function canonical (domains, read) {
  const result = [];
  for (const domain of domains) {
    if (!positive(domain?.vrfId)) return null;
    const { linuxTableId, vppTableId, ...copy } = domain;
    if (read && (linuxTableId !== domain.vrfId || vppTableId !== domain.vrfId)) return null;
    for (const key of ['members', 'routes', 'exports', 'tunnels', 'policies']) {
      if (!Array.isArray(copy[key])) return null;
      // Wire entries are flat objects. Normalize field order before sorting.
      copy[key] = copy[key].map(entry => {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
        return JSON.stringify(entry, Object.keys(entry).sort());
      }).sort();
    }
    result.push(copy);
  }
  return result.sort((a, b) => a.vrfId - b.vrfId);
}

function readBackMatches (sent, actual) {
  if (sent?.contract !== CONTRACT_VERSION || actual?.contract !== CONTRACT_VERSION ||
      !positive(sent.generation) || actual.generation !== sent.generation ||
      !Array.isArray(sent.vrfs) || !Array.isArray(actual.vrfs)) return false;
  const expected = canonical(sent.vrfs, false);
  return expected !== null && isDeepStrictEqual(expected, canonical(actual.vrfs, true));
}

const failureCode = err => Object.values(ERROR_CODES).includes(err?.errorCode)
  ? err.errorCode
  : ERROR_CODES.APPLY_FAILED;

function createVrfReconciler ({
  generationModel, vrfModel, now = () => new Date(), sendTask, enqueue,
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
    await task('vrf.replace', sent);
    if (isEnabled() !== true) return disabled;
    const { contract, generation } = sent;
    const actual = await task('vrf.read', { contract, generation });
    if (!readBackMatches(sent, actual)) {
      throw Object.assign(new Error('Read-back mismatch'), { errorCode: ERROR_CODES.MISMATCH });
    }
  }

  async function run ({ orgId, deviceId, advertisement }) {
    if (isEnabled() !== true) return disabled;
    const scope = { org: orgId, device: deviceId };
    const record = await generationModel.findOne(scope);
    const rows = await vrfModel.find(scope).sort({ _id: 1 }).lean();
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
    const ad = parseAdvertisement(advertisement?.vrf ? advertisement : { vrf: advertisement });
    const { agentBuild, linuxBuild, vppBuild } = ad || {};
    if (!ad || !isAcceptedBuild({ agentBuild, linuxBuild, vppBuild }, allowlist)) {
      return fail(ERROR_CODES.UNSUPPORTED, 'pending');
    }
    const sent = buildReplacePayload({ rows, generation });
    if (sent.errorCode) return fail(sent.errorCode);
    if (isEnabled() !== true) return disabled;
    try {
      await enqueue('vrf.reconcile', {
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
      const rollback = buildReplacePayload({ rows: lastVerified.rows, generation: generation + 1 });
      const result = { state: 'error', errorCode, rolledBack: false };
      // Reserve g+1 for restoration and g+2 for the next desired-state replay.
      const next = generation + 2;
      if (!await write({ ...result, observed: null, generation: next })) return stale;
      if (!rollback.errorCode) {
        try {
          const stopped = await apply(rollback);
          if (stopped) return stopped;
          result.rolledBack = true;
        } catch {
          // Preserve the original failure independently of the rollback outcome.
        }
      }
      return await write(result, next) ? result : stale;
    }
    const result = { state: 'applied', errorCode: null };
    const tables = sent.vrfs.map(v => v.vrfId).sort((a, b) => a - b);
    return await write({
      ...result,
      observed: { generation, tables, checkedAt: now() },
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
  CONTRACT_VERSION, ERROR_CODES, buildReplacePayload, readBackMatches, createVrfReconciler
};
