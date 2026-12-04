describe('public endpoint configuration', () => {
  const originalEnv = process.env;
  const publicEndpoint = 'manage.miwide.com:443';
  const publicOrigin = 'https://manage.miwide.com';

  beforeEach(() => {
    process.env = { ...originalEnv };
    for (const key of [
      'REST_SERVER_URL', 'AGENT_BROKER_URL', 'AGENT_BROKER', 'UI_SERVER_URL',
      'CORS_WHITE_LIST', 'CORS_WHITELIST', 'HTTPS_PORT', 'REDIRECT_HTTPS_PORT'
    ]) {
      delete process.env[key];
    }
    process.env.USER_SECRET_KEY = 'test-user-token-secret-value-32-bytes';
    process.env.DEVICE_SECRET_KEY = 'test-device-token-secret-value-32-bytes';
    jest.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    process.env = originalEnv;
    jest.restoreAllMocks();
  });

  function loadConfig (environment) {
    let config;
    jest.isolateModules(() => {
      config = require('../configs')(environment);
    });
    return config;
  }

  it('defaults to public HTTPS endpoints and retains internal port defaults', () => {
    const config = loadConfig('development');

    expect(config.get('restServerUrl', 'list')).toEqual([publicEndpoint]);
    expect(config.get('agentBroker', 'list')).toEqual([publicEndpoint]);
    expect(config.get('uiServerUrl', 'list')).toEqual([publicOrigin]);
    expect(config.get('corsWhiteList', 'list')).toContain(publicOrigin);
    expect(config.get('corsWhiteList', 'list')).not.toContain(publicOrigin + ':3443');
    expect(config.get('httpsPort', 'number')).toBe(3443);
    expect(config.get('redirectHttpsPort', 'number')).toBe(3443);
  });

  it.each(['production', 'hosted', 'manage', 'appqa01', 'appqa02'])(
    'uses the public broker in the %s profile',
    (environment) => {
      expect(loadConfig(environment).get('agentBroker', 'list')).toEqual([publicEndpoint]);
    }
  );

  it('honors endpoint, CORS, and HTTPS port overrides', () => {
    process.env.REST_SERVER_URL = 'rest.example:8443';
    process.env.AGENT_BROKER_URL = 'broker.example:8443,backup.example:8443';
    process.env.UI_SERVER_URL = 'https://ui.example';
    process.env.CORS_WHITELIST = 'https://ui.example';
    process.env.HTTPS_PORT = '13443';
    process.env.REDIRECT_HTTPS_PORT = '14443';

    const config = loadConfig('development');

    expect(config.get('restServerUrl', 'list')).toEqual(['rest.example:8443']);
    expect(config.get('agentBroker', 'list')).toEqual([
      'broker.example:8443', 'backup.example:8443'
    ]);
    expect(config.get('uiServerUrl', 'list')).toEqual(['https://ui.example']);
    expect(config.get('corsWhiteList', 'list')).toEqual(['https://ui.example']);
    expect(config.get('httpsPort', 'number')).toBe(13443);
    expect(config.get('redirectHttpsPort', 'number')).toBe(14443);
  });
});
