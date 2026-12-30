'use strict';

// Verified on lab X-1 (final19 image, 2026-12-30): steering apply, traffic
// diversion, VPP main-FIB isolation after rollback and replay evidence is
// recorded in DEVELOPMENT-TRACKER.md.
const ACCEPTED_BUILDS = Object.freeze([
  Object.freeze({
    agentBuild: '6.6.7', linuxBuild: '13-trixie', vppBuild: '26.02-rc0', identityKind: 'app'
  })
]);
const builds = ['agentBuild', 'linuxBuild', 'vppBuild'];
const keys = [...builds, 'identityKind'];
const exact = (value, fields) => value !== null && typeof value === 'object' &&
  !Array.isArray(value) && Reflect.ownKeys(value).length === fields.length &&
  fields.every(key => Object.prototype.hasOwnProperty.call(value, key));
const valid = (value, fields = keys) => fields.every(key => typeof value[key] === 'string' &&
  value[key].length > 0 && value[key].trim() === value[key]);

function parseAdvertisement (session) {
  if (!exact(session, ['appDiversion']) ||
      !exact(session.appDiversion, ['contract', ...builds, 'identityKinds'])) return null;
  const { contract, agentBuild, linuxBuild, vppBuild, identityKinds } = session.appDiversion;
  const ad = { contract, agentBuild, linuxBuild, vppBuild };
  // Only one identity kind is supported, and duplicates are forbidden.
  if (contract !== 1 || !valid(ad, builds) || !Array.isArray(identityKinds) ||
      identityKinds.length !== 1 || identityKinds[0] !== 'app') return null;
  return Object.freeze({ ...ad, identityKinds: Object.freeze([...identityKinds]) });
}

function isAcceptedBuild (tuple, allowlist = ACCEPTED_BUILDS) {
  return exact(tuple, keys) && valid(tuple) && Array.isArray(allowlist) &&
    allowlist.some(entry => exact(entry, keys) && keys.every(key => entry[key] === tuple[key]));
}

module.exports = { ACCEPTED_BUILDS, parseAdvertisement, isAcceptedBuild };
