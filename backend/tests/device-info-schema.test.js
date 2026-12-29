/** @jest-environment node */
jest.mock('../configs', () => () => ({ get: () => '6.0.0' }));

const { validateDeviceInfoMessage } = require('../websocket/deviceInfoSchema');

const baseline = {
  device: '6.6.7',
  components: {
    agent: { version: '6.6.7' },
    router: { version: '6.6.7' },
    vpp: { version: '26.2.0' },
    frr: { version: '9.1.0' }
  }
};

describe('validateDeviceInfoMessage', () => {
  test('accepts device info without advertisements', () => {
    expect(validateDeviceInfoMessage(baseline)).toEqual({ valid: true, err: '' });
  });

  test('accepts netflow, vrf and appDiversion advertisements', () => {
    const msg = {
      ...baseline,
      netflow: { contract: 1, versions: [10], agentBuild: '6.6.7', vppBuild: '26.02-rc0' },
      vrf: { contract: 1 },
      appDiversion: { contract: 1 }
    };
    expect(validateDeviceInfoMessage(msg)).toEqual({ valid: true, err: '' });
  });

  test('rejects unknown top-level keys', () => {
    expect(validateDeviceInfoMessage({ ...baseline, bogus: {} })).toEqual({
      valid: false, err: '"bogus" is not allowed'
    });
  });

  test('rejects invalid component versions', () => {
    const components = { ...baseline.components, agent: { version: 'not-a-version' } };
    expect(validateDeviceInfoMessage({ ...baseline, components })).toEqual({
      valid: false, err: 'invalid agent version not-a-version'
    });
  });

  test('requires netflow to be an object', () => {
    expect(validateDeviceInfoMessage({ ...baseline, netflow: 'enabled' })).toEqual({
      valid: false, err: '"netflow" must be of type object'
    });
  });
});
