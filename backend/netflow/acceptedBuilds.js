// Promote exact tuples only after completing docs/netflow-runbook.md.
const ACCEPTED_BUILDS = Object.freeze([]);
const validBuild = value => typeof value === 'string' && value.trim().length > 0;
const validVersion = value => [5, 9, 10].includes(value);
const exactKeys = (value, keys) => value !== null && typeof value === 'object' &&
  !Array.isArray(value) && Reflect.ownKeys(value).length === keys.length &&
  keys.every(key => Object.prototype.hasOwnProperty.call(value, key));

function parseAdvertisement (session) {
  if (!exactKeys(session, ['netflow']) ||
      !exactKeys(session.netflow, ['contract', 'versions', 'agentBuild', 'vppBuild'])) return null;
  const { contract, versions, agentBuild, vppBuild } = session.netflow;
  if (contract !== 1 || !validBuild(agentBuild) || !validBuild(vppBuild) ||
      !Array.isArray(versions) || !versions.length || versions.length > 3 ||
      new Set(versions).size !== versions.length || ![...versions].every(validVersion)) return null;
  return Object.freeze({ contract, versions: Object.freeze([...versions]), agentBuild, vppBuild });
}

function isAcceptedBuild (tuple, allowlist = ACCEPTED_BUILDS) {
  if (!exactKeys(tuple, ['agentBuild', 'vppBuild', 'version']) || !Array.isArray(allowlist)) {
    return false;
  }
  const { agentBuild, vppBuild, version } = tuple;
  return validBuild(agentBuild) && validBuild(vppBuild) && validVersion(version) &&
    allowlist.some(entry => entry?.agentBuild === agentBuild &&
      entry.vppBuild === vppBuild && entry.version === version);
}

module.exports = { ACCEPTED_BUILDS, parseAdvertisement, isAcceptedBuild };
