'use strict';

// Verified on lab X-1 (final18 image, 2026-12-30): VPP-only VRF apply, read-back,
// rollback and reboot replay evidence is recorded in DEVELOPMENT-TRACKER.md.
const ACCEPTED_BUILDS = Object.freeze([
  Object.freeze({ agentBuild: '6.6.7', linuxBuild: '13-trixie', vppBuild: '26.02-rc0' })
]);
const keys = ['agentBuild', 'linuxBuild', 'vppBuild'];
const exact = (value, fields) => value !== null && typeof value === 'object' &&
  !Array.isArray(value) && Reflect.ownKeys(value).length === fields.length &&
  fields.every(key => Object.prototype.hasOwnProperty.call(value, key));
const valid = value => keys.every(key => typeof value[key] === 'string' &&
  value[key].length > 0 && value[key].trim() === value[key]);

function parseAdvertisement (session) {
  if (!exact(session, ['vrf']) || !exact(session.vrf, ['contract', ...keys])) return null;
  const { contract, agentBuild, linuxBuild, vppBuild } = session.vrf;
  const ad = { contract, agentBuild, linuxBuild, vppBuild };
  return contract === 1 && valid(ad) ? Object.freeze(ad) : null;
}

function isAcceptedBuild (tuple, allowlist = ACCEPTED_BUILDS) {
  return exact(tuple, keys) && valid(tuple) && Array.isArray(allowlist) &&
    allowlist.some(entry => exact(entry, keys) && keys.every(key => entry[key] === tuple[key]));
}

module.exports = { ACCEPTED_BUILDS, parseAdvertisement, isAcceptedBuild };
