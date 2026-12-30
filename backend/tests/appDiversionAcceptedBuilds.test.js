/** @jest-environment node */
const {
  ACCEPTED_BUILDS, parseAdvertisement, isAcceptedBuild
} = require('../appDiversion/acceptedBuilds');

// The advertisement recorded on lab X-1 (final19, 2026-12-30) and in the tracker.
const advertisement = {
  appDiversion: {
    contract: 1,
    agentBuild: '6.6.7',
    linuxBuild: '13-trixie',
    vppBuild: '26.02-rc0',
    identityKinds: ['app']
  }
};
const tuple = {
  agentBuild: '6.6.7', linuxBuild: '13-trixie', vppBuild: '26.02-rc0', identityKind: 'app'
};

test('production allowlist carries exactly the verified final19 tuple', () => {
  expect(Object.isFrozen(ACCEPTED_BUILDS)).toBe(true);
  expect(ACCEPTED_BUILDS).toEqual([tuple]);
  expect(isAcceptedBuild(tuple)).toBe(true);
});

test('matches the parsed X-1 advertisement and rejects build drift', () => {
  const parsed = parseAdvertisement(advertisement);
  expect(parsed).toEqual(advertisement.appDiversion);
  expect(isAcceptedBuild({
    agentBuild: parsed.agentBuild,
    linuxBuild: parsed.linuxBuild,
    vppBuild: parsed.vppBuild,
    identityKind: parsed.identityKinds[0]
  })).toBe(true);
  expect(isAcceptedBuild({ ...tuple, agentBuild: '6.6.8' })).toBe(false);
  expect(isAcceptedBuild({ ...tuple, vppBuild: '26.02-rc1' })).toBe(false);
  expect(isAcceptedBuild({ ...tuple, linuxBuild: '12-bookworm' })).toBe(false);
  expect(isAcceptedBuild({ ...tuple, identityKind: 'process' })).toBe(false);
  expect(isAcceptedBuild({ ...tuple, extra: true })).toBe(false);
});

test('rejects malformed advertisements', () => {
  expect(parseAdvertisement({
    appDiversion: { ...advertisement.appDiversion, contract: 2 }
  })).toBeNull();
  expect(parseAdvertisement({
    appDiversion: { ...advertisement.appDiversion, extra: 1 }
  })).toBeNull();
  expect(parseAdvertisement({
    appDiversion: { ...advertisement.appDiversion, linuxBuild: '' }
  })).toBeNull();
  expect(parseAdvertisement(null)).toBeNull();
});
