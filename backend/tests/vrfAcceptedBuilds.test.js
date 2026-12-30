/** @jest-environment node */
const {
  ACCEPTED_BUILDS, parseAdvertisement, isAcceptedBuild
} = require('../vrf/acceptedBuilds');

// The advertisement recorded on lab X-1 (final18, 2026-12-30) and in the tracker.
const advertisement = {
  vrf: {
    contract: 1, agentBuild: '6.6.7', linuxBuild: '13-trixie', vppBuild: '26.02-rc0'
  }
};

test('production allowlist carries exactly the verified final18 tuple', () => {
  expect(Object.isFrozen(ACCEPTED_BUILDS)).toBe(true);
  expect(ACCEPTED_BUILDS).toEqual([{
    agentBuild: '6.6.7', linuxBuild: '13-trixie', vppBuild: '26.02-rc0'
  }]);
  expect(isAcceptedBuild({
    agentBuild: '6.6.7', linuxBuild: '13-trixie', vppBuild: '26.02-rc0'
  })).toBe(true);
});

test('matches the parsed X-1 advertisement and rejects build drift', () => {
  const parsed = parseAdvertisement(advertisement);
  expect(parsed).toEqual({
    contract: 1, agentBuild: '6.6.7', linuxBuild: '13-trixie', vppBuild: '26.02-rc0'
  });
  expect(isAcceptedBuild({
    agentBuild: parsed.agentBuild,
    linuxBuild: parsed.linuxBuild,
    vppBuild: parsed.vppBuild
  })).toBe(true);
  expect(isAcceptedBuild({
    agentBuild: '6.6.8', linuxBuild: '13-trixie', vppBuild: '26.02-rc0'
  })).toBe(false);
  expect(isAcceptedBuild({
    agentBuild: '6.6.7', linuxBuild: '13-trixie', vppBuild: '26.02-rc1'
  })).toBe(false);
  expect(isAcceptedBuild({
    agentBuild: '6.6.7', linuxBuild: '13-trixie', vppBuild: '26.02-rc0', extra: true
  })).toBe(false);
});

test('rejects malformed advertisements', () => {
  expect(parseAdvertisement({
    vrf: { contract: 2, agentBuild: 'a', linuxBuild: 'b', vppBuild: 'c' }
  })).toBeNull();
  expect(parseAdvertisement({
    vrf: { contract: 1, agentBuild: 'a', linuxBuild: 'b', vppBuild: 'c', extra: 1 }
  })).toBeNull();
  expect(parseAdvertisement({
    vrf: { contract: 1, agentBuild: 'a', linuxBuild: '', vppBuild: 'c' }
  })).toBeNull();
  expect(parseAdvertisement(null)).toBeNull();
});
