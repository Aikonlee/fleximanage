const mockConfig = { shouldRedirectHttps: true, redirectHttpsPort: 3443 };
jest.mock('../configs', () => () => ({ get: key => mockConfig[key] }));
const redirectHttps = require('../utils/redirectHttps');

test.each(['manage.example:443', 'https://manage.example:443'])('redirects using %s', server => {
  mockConfig.restServerUrl = [server];
  const redirect = jest.fn();
  redirectHttps({ hostname: 'evil.example', url: '//evil.example/a?q=1' }, { redirect }, jest.fn());
  expect(redirect).toHaveBeenCalledWith(307, 'https://manage.example:3443//evil.example/a?q=1');
});

test.each([[true, true, '/'], [true, false, '/.well-known/acme-challenge/a'], [false, false, '/']])(
  'preserves bypass with enabled=%s secure=%s path=%s', (enabled, secure, url) => {
    mockConfig.shouldRedirectHttps = enabled;
    const next = jest.fn();
    redirectHttps({ secure, url }, {}, next);
    expect(next).toHaveBeenCalled();
  }
);
