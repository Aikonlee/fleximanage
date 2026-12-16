const configs = require('../configs')();

module.exports = function redirectHttps (req, res, next) {
  if (!configs.get('shouldRedirectHttps', 'boolean') ||
      req.secure || req.url.startsWith('/.well-known/acme-challenge')) {
    return next();
  }

  const server = configs.get('restServerUrl', 'list')[0];
  const { hostname } = new URL(server.includes('://') ? server : 'https://' + server);
  const path = req.url.startsWith('/') ? req.url : '/' + req.url;
  return res.redirect(307, 'https://' + hostname + ':' + configs.get('redirectHttpsPort') + path);
};
