'use strict';

function parseVersion (value) {
  const raw = String(value || '').trim();
  if (!raw) return null;

  const dash = raw.indexOf('-');
  const core = dash === -1 ? raw : raw.slice(0, dash);
  const build = dash === -1 ? null : raw.slice(dash + 1);
  const nums = core.split('.').map(part => (/^\d+$/.test(part) ? Number(part) : NaN));
  if (nums.some(number => !Number.isFinite(number))) return null;

  const parsedBuild = build === null
    ? null
    : (Number.isFinite(Number(build)) ? Number(build) : build);
  return { nums, build: parsedBuild };
}

// Compare two component/device versions. The release feed uses a numeric
// core with an optional numeric build suffix (6.6.7-1); an empty version
// is treated as "nothing installed".
function compareVersions (left, right) {
  const a = parseVersion(left);
  const b = parseVersion(right);
  if (!a && !b) return 0;
  if (!a) return -1;
  if (!b) return 1;

  const length = Math.max(a.nums.length, b.nums.length);
  for (let index = 0; index < length; index += 1) {
    const av = a.nums[index] || 0;
    const bv = b.nums[index] || 0;
    if (av !== bv) return av < bv ? -1 : 1;
  }

  if (a.build === b.build) return 0;
  if (a.build === null) return 1; // A release is newer than a prerelease build.
  if (b.build === null) return -1;
  if (typeof a.build === 'number' && typeof b.build === 'number') {
    return a.build < b.build ? -1 : 1;
  }
  return String(a.build) < String(b.build) ? -1 : 1;
}

module.exports = { compareVersions };
