const appLogic = require('../applications')();
appLogic.buildApps();
const identifier = 'com.flexiwan.monitorntop';
const handler = appLogic.apps[identifier];

const configuration = { serverPort: 9000, affinity: 1, adminPassword: 'secret' };
const application = { _id: 'app1', configuration };
const interfaces = ['0000:03:00.0', 'pppoe0'];
const device = {
  _id: 'dev1',
  name: 'edge1',
  interfaces: [
    { name: 'GE0/1', devId: '0000:03:00.0', type: 'WAN', deviceType: 'dpdk' },
    { name: 'GE0/2', devId: '0000:04:00.0', type: 'LAN', deviceType: 'dpdk' },
    { name: 'pppoe0', devId: 'pppoe0', type: 'WAN', deviceType: 'pppoe' }
  ],
  applications: [{ app: application._id, configuration: { interfaces } }]
};
const valid = { valid: true, err: '' };

describe('NTOP-NG configuration', () => {
  it('registers the handler and drops unknown fields', async () => {
    const request = { ...configuration, unknown: true };
    expect(await appLogic.call(identifier, 'pickAllowedFieldsOnly', null, request))
      .toEqual(configuration);
  });

  it('reports password status without exposing or changing the password', async () => {
    const input = { ...configuration };
    expect(await handler.selectConfigurationParams(input)).toEqual({
      serverPort: 9000, affinity: 1, adminPasswordConfigured: true
    });
    expect(input).toEqual(configuration);
    expect(await handler.selectConfigurationParams({ adminPassword: '' }))
      .toEqual({ adminPasswordConfigured: false });
  });

  it.each([
    configuration, { adminPassword: 'newsecret' }, { serverPort: '65535', adminPassword: '' }
  ])('accepts configuration %j', async request => {
    expect(await handler.validateConfiguration(request, application)).toEqual(valid);
  });

  it.each([
    { serverPort: 70000 }, { serverPort: 0 }, { serverPort: '1.5' },
    { affinity: -1 }, { affinity: 0.5 }, { adminPassword: 'x'.repeat(129) }
  ])('rejects invalid configuration %j', async request => {
    expect((await handler.validateConfiguration(request, application)).valid).toBe(false);
  });

  it('requires a configured port for installation', async () => {
    for (const app of [{}, { configuration: {} }, { configuration: { serverPort: '' } }]) {
      expect(await handler.validateInstallRequest(app, device)).toEqual({
        valid: false, err: 'NTOP-NG server port is not configured'
      });
    }
    expect(await handler.validateInstallRequest(application, device)).toEqual(valid);
  });

  it('compares only effective port, affinity and password changes', async () => {
    expect(await handler.needToUpdatedDevices(null, undefined)).toBe(false);
    expect(await handler.needToUpdatedDevices(configuration, { ...configuration })).toBe(false);
    const equivalent = { ...configuration, serverPort: '9000', affinity: '1', extra: true };
    expect(await handler.needToUpdatedDevices(configuration, equivalent)).toBe(false);
    for (const change of [{ serverPort: 9001 }, { affinity: 0 }, { adminPassword: '' }]) {
      const updated = { ...configuration, ...change };
      expect(await handler.needToUpdatedDevices(configuration, updated)).toBe(true);
    }
  });

  it('has no application subnet', async () => {
    expect(await handler.getApplicationSubnet(application)).toEqual([]);
  });
});

describe('NTOP-NG device interfaces', () => {
  const validate = (selection, devices) =>
    handler.validateDeviceConfigurationRequest(application, { interfaces: selection }, devices);

  it('requires one to sixteen non-empty identifiers', async () => {
    const tooMany = Array.from({ length: 17 }, (_, i) => String(i));
    for (const selection of [undefined, [], [''], tooMany]) {
      expect((await validate(selection)).valid).toBe(false);
    }
    expect(await validate(interfaces)).toEqual(valid);
  });

  it('checks each device and identifies the missing interface', async () => {
    expect(await validate(['GE0/1', 'pppoe0'], [device])).toEqual(valid);
    const other = { _id: 'dev2', interfaces: [] };
    expect(await validate(['GE0/1'], [device, other])).toEqual({
      valid: false, err: expect.stringContaining('GE0/1 on device dev2')
    });
    expect((await validate(['missing'], [device])).err).toContain('edge1');
  });

  it('rejects duplicate selections by ID and name', async () => {
    expect((await validate(['0000:03:00.0', 'GE0/1'], [device])).valid).toBe(false);
  });

  it('maps interface names and IDs and preserves the PPPoE type', async () => {
    const selection = { interfaces: ['GE0/1', '0000:04:00.0', 'pppoe0'] };
    expect(await handler.getDeviceSpecificConfiguration(application, device, selection))
      .toEqual({
        interfaces: [
          { devId: '0000:03:00.0', ifName: 'GE0/1', ifType: 'wan' },
          { devId: '0000:04:00.0', ifName: 'GE0/2', ifType: 'lan' },
          { devId: 'pppoe0', ifName: 'pppoe0', ifType: 'pppoe' }
        ]
      });
  });

  it('throws when mapping an unknown interface', async () => {
    const selection = { interfaces: ['missing'] };
    await expect(handler.getDeviceSpecificConfiguration(application, device, selection))
      .rejects.toThrow('missing');
  });
});

describe('NTOP-NG agent tasks', () => {
  const params = { identifier, name: 'NTOP-NG' };
  const applicationParams = {
    interfaces, serverPort: '9000', affinity: 1, adminPassword: 'secret'
  };
  const tasks = op => handler.getTasks(device, application, op, params);
  const configTask = {
    entity: 'agent', message: 'add-app-config', params: { ...params, applicationParams }
  };

  it('installs before configuring with the same agent parameters', async () => {
    expect(await tasks('install')).toEqual([
      { ...configTask, message: 'add-app-install' }, configTask
    ]);
    expect(await tasks('config')).toEqual([configTask]);
  });

  it('sends no application settings on uninstall and ignores unknown operations', async () => {
    expect(await tasks('uninstall')).toEqual([{
      entity: 'agent', message: 'remove-app-install', params: { ...params, applicationParams: {} }
    }]);
    expect(await tasks('unknown')).toEqual([]);
  });

  it('handles populated app IDs and omits unset passwords', async () => {
    const populated = { applications: [{ app: application, configuration: { interfaces } }] };
    const app = { _id: 'app1', configuration: { affinity: '2', adminPassword: '' } };
    expect(await handler.getParams(populated, app, 'config')).toStrictEqual({
      applicationParams: { interfaces, serverPort: '9000', affinity: 2 }
    });
    expect(await handler.getParams({}, { _id: 'app1' }, 'install')).toStrictEqual({
      applicationParams: { interfaces: [], serverPort: '9000', affinity: 0 }
    });
  });
});
