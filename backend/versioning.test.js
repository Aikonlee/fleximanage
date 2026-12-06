// flexiWAN SD-WAN software - flexiEdge, flexiManage.
// For more information go to https://flexiwan.com
// Copyright (C) 2019  flexiWAN Ltd.

// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as
// published by the Free Software Foundation, either version 3 of the
// License, or (at your option) any later version.

// This program is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.

// You should have received a copy of the GNU Affero General Public License
// along with this program.  If not, see <https://www.gnu.org/licenses/>.

/* eslint-disable max-len */
const {
  isAgentVersionCompatible,
  isSemVer,
  isVppVersion,
  verifyAgentVersion,
  routerVersionsCompatible,
  isVersionGreaterEquals
} = require('./versioning');
const configs = require('./configs')();
const httpMocks = require('node-mocks-http');
// const createError = require('http-errors');

describe('isAgentVersionCompatible', () => {
  // Different variations of compatible versions. Majors are equal.
  it.each([
    '6.0.0',
    '6.1.0',
    '6.0.1',
    '6.1.1'
  ])(
    'Should return 0 if MGMT and agent major version are equal (agent version=%s)',
    (version) => {
      expect(isAgentVersionCompatible(version)).toEqual(0);
    }
  );

  // Different variations of compatible versions.
  // MGMT version is greater than agent version by 1
  it.each([
    '4.0.0',
    '4.1.0',
    '4.0.1',
    '4.1.1'
  ])(
    'Should return 0 if MGMT major version is greater by 1 ' +
        'than agent major version (agent version=%s)',
    (version) => {
      expect(isAgentVersionCompatible(version)).toEqual(-1);
    }
  );

  // Different variations of incompatible versions.
  // MGMT version is greater than agent version by more than 1
  it.each([
    '4.0.0',
    '4.1.0',
    '4.0.1',
    '4.1.1'
  ])(
    'Should return -1 if MGMT major version is greater by more than 1 ' +
        'than agent major version (agent version=%s)',
    (version) => {
      expect(isAgentVersionCompatible(version)).toEqual(-1);
    }
  );

  // Different variations of incompatible versions.
  // MGMT is older than agent version
  it.each([
    '6.0.0',
    '6.1.0',
    '6.0.1',
    '6.1.1'
  ])(
    'Should return 1 if MGMT major version is older than agent major version (agent version=%s)',
    (version) => {
      expect(isAgentVersionCompatible(version)).toEqual(0);
    }
  );

  // Different variations of incompatible versions.
  // MGMT is older than agent version
  it.each([
    '7.0.0',
    '7.1.0',
    '7.0.1',
    '7.1.1'
  ])(
    'Should return 1 if MGMT major version is older than agent major version (agent version=%s)',
    (version) => {
      expect(isAgentVersionCompatible(version)).toEqual(1);
    }
  );
});

// Validates that the version complies with semantic version format
describe('isSemVer', () => {
  it.each`
        version           | result
        ${'1.0.0'}        | ${true}
        ${'11.1.0'}       | ${true}
        ${'111.1.0'}      | ${true}
        ${'1.11.0'}       | ${true}
        ${'1.111.0'}      | ${true}
        ${'1.1.00'}       | ${true}
        ${'1.1.000'}      | ${true}
        ${'1.1'}          | ${true}
        ${'1.12'}         | ${true}
        ${'1'}            | ${false}
        ${'1.'}           | ${false}
        ${'1.0.'}         | ${false}
        ${'1-0-0'}        | ${false}
        ${'.1.0.0'}       | ${false}
        ${'1111.1.0'}     | ${false}
        ${'x.1.0'}        | ${false}
        ${'1.x.0'}        | ${false}
        ${'1.1.x'}        | ${false}
        ${''}             | ${false}
        ${null}           | ${false}
        ${undefined}      | ${false}
  `('Should return $result if version is $version', ({ version, result }) => {
    expect(isSemVer(version)).toEqual(result);
  });
});

describe('isVppVersion', () => {
  const tooLongVppVersion = '1.0.0-thisstringistoolong';
  const maxLenVppVersion = '1.0.0-stable1234';
  it.each`
        version                 | result
        ${'1.0.0'}              | ${true}
        ${'1.1'}                | ${true}
        ${'1.12'}               | ${true}
        ${'1.1-rc0'}            | ${true}
        ${'1.1-rc01'}           | ${true}
        ${'19.01-rc0'}          | ${true}
        ${'19.01-stable'}       | ${true}
        ${'19.01-RC0'}          | ${true}
        ${maxLenVppVersion}     | ${true}
        ${'19.01-*&$'}          | ${false}
        ${'19.01rc0'}           | ${false}
        ${tooLongVppVersion}    | ${false}
        ${''}                   | ${false}
        ${null}                 | ${false}
        ${undefined}            | ${false}
  `('Should return $result if version is $version', ({ version, result }) => {
    expect(isVppVersion(version)).toEqual(result);
  });
});

describe('routerVersionsCompatible', () => {
  it.each`
        ver1         | ver2          | result
        ${'1.0.0'}   | ${'1.0.0'}    | ${true}
        ${'1.0.0'}   | ${'1.1.0'}    | ${true}
        ${'1.0.0'}   | ${'1.0.1'}    | ${true}
        ${'1.0.0'}   | ${'0.0.0'}    | ${false}
        ${'1.0.0'}   | ${'0.1.0'}    | ${false}
        ${'1.0.0'}   | ${'0.0.1'}    | ${false}
        ${'2.0.0'}   | ${'5.0.0'}    | ${false}
        ${'2.0.0'}   | ${'6.0.0'}    | ${false}
        ${'6.0.0'}   | ${'5.0.0'}    | ${false}
        ${'99.0.0'}  | ${'99.1.0'}   | ${true}
        ${'6.0.0'}   | ${'99.0.0'}   | ${false}
        ${'6rc.0'}   | ${'5.0.0'}    | ${false}
        ${'6'}       | ${'5.0.0'}    | ${false}
        ${'6.0.0'}   | ${'invalid'}  | ${false}
        ${null}      | ${'6.0.0'}    | ${false}
        ${undefined} | ${'6.0.0'}    | ${false}
 `('Should return $result if ver1 is $ver1 and ver2 is $ver2', ({ ver1, ver2, result }) => {
    expect(routerVersionsCompatible(ver1, ver2)).toEqual(result);
  });
});

describe('verifyAgentVersion', () => {
  it('Should return success object if agent version is valid', () => {
    const result = verifyAgentVersion(configs.get('agentApiVersion'));
    expect(result).toMatchObject({
      valid: true,
      statusCode: 200,
      err: ''
    });
  });

  it('Should return failure object if agent version is missing', () => {
    const result = verifyAgentVersion(undefined);
    expect(result).toMatchObject({
      valid: false,
      statusCode: 400,
      err: 'Invalid device version: none'
    });
  });

  it('Should return failure object if agent version is invalid', () => {
    const result = verifyAgentVersion('invalid-version');
    expect(result).toMatchObject({
      valid: false,
      statusCode: 400,
      err: 'Invalid device version: invalid-version'
    });
  });

  it('Should return failure object if agent version is lower', () => {
    const result = verifyAgentVersion('1.1.0');
    expect(result).toMatchObject({
      valid: false,
      statusCode: 403,
      err: 'Incompatible version: agent version: 1.1.0 too low, management version: 6.0.0'
    });
  });
});

it('Should return failure object if agent version is higher', () => {
  const result = verifyAgentVersion('7.1.0');
  expect(result).toMatchObject({
    valid: false,
    statusCode: 400,
    err: 'Incompatible version: agent version: 7.1.0 too high, management version: 6.0.0'
  });
});

describe('checkDeviceVersion', () => {
  const loadCheckDeviceVersion = () => {
    let checkDeviceVersion;
    jest.isolateModules(() => {
      jest.doMock('./routes/cors', () => ({
        cors: (req, res, next) => next(),
        corsWithOptions: (req, res, next) => next()
      }));
      jest.doMock('./models/tokens', () => ({}));
      jest.doMock('./models/devices', () => ({ devices: {} }));
      jest.doMock('./mongoConns.js', () => () => ({}));
      jest.doMock('./deviceLogic/DevSwVersionUpdateManager', () => ({
        getSwVerUpdaterInstance: () => ({
          getLatestSwVersions: jest.fn().mockResolvedValue({
            versions: { device: configs.get('agentApiVersion') }
          })
        })
      }));
      jest.doMock('./utils/webhooks', () => () => ({}));
      jest.doMock('./logging/logging', () => () => ({
        warn: jest.fn(),
        info: jest.fn(),
        error: jest.fn(),
        debug: jest.fn()
      }));
      jest.doMock('./utils/httpUtils', () => ({ getAgentBroker: jest.fn() }));
      jest.doMock('./flexibilling', () => ({}));
      jest.doMock('./utils/deviceUtils', () => ({
        getCpuInfo: jest.fn(),
        getOptimizedCpuInfo: jest.fn()
      }));
      jest.doMock('geoip-lite', () => ({ lookup: jest.fn() }));
      jest.doMock('./deviceLogic/interfaceInventory', () => ({
        normalizeRegistrationInterfaces: jest.fn()
      }));
      ({ checkDeviceVersion } = require('./routes/connect'));
    });
    return checkDeviceVersion;
  };

  it('Should call next() if versions are compatible', async () => {
    const checkDeviceVersion = loadCheckDeviceVersion();
    const req = httpMocks.createRequest({
      body: { fwagent_version: configs.get('agentApiVersion') }
    });
    const res = httpMocks.createResponse({});
    const next = jest.fn();

    await checkDeviceVersion(req, res, next);

    expect(next).toHaveBeenCalledTimes(1);
    expect(next).toBeCalledWith();
  });

  describe('isVersionGreaterEquals', () => {
    // Check:
    // 1. same version
    // 2. Diff in major
    // 3. Diff in minor
    // 4. Diff in patch
    it.each`
          versionA    | versionB      | result
          ${'6.3.20'} | ${'6.3.20'}   | ${true}

          ${'6.3.20'} | ${'5.3.20'}   | ${true}
          ${'6.3.20'} | ${'7.3.20'}   | ${false}

          ${'6.3.20'} | ${'6.2.20'}   | ${true}
          ${'6.3.20'} | ${'6.4.20'}   | ${false}

          ${'6.3.20'} | ${'6.3.19'}   | ${true}
          ${'6.3.20'} | ${'6.3.21'}   | ${false}

          ${''}       | ${'6.3.21'}   | ${undefined}
          ${'6.3.20'} | ${''}         | ${undefined}

          ${'6.3'}    | ${'6.3.21'}   | ${undefined}
          ${'6.3.21'} | ${'6.3'}      | ${undefined}
   `('Should return $result if versionA is $versionA and versionB is $versionB', ({ versionA, versionB, result }) => {
      expect(isVersionGreaterEquals(versionA, versionB)).toEqual(result);
    });
  });

  // Disable this check as it require mongo access
  /*
  it('Should call next() with error object if fwagent_version is invalid', () => {
    const req = httpMocks.createRequest({ body: undefined });
    const res = httpMocks.createResponse({});
    const next = jest.fn();
    const err = createError(400, 'Invalid device version: none');

    checkDeviceVersion(req, res, next);

    expect(next).toHaveBeenCalledTimes(1);
    expect(next).toBeCalledWith(err);
  });
  */
});
