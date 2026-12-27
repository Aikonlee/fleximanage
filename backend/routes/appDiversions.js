'use strict';

// Access keys require one org query. UI JWTs use the signed default org,
// and an optional org query must match it. Verify membership in both cases.
const express = require('express');
const Controller = require('../controllers/AppDiversionsController');
const bits = { GET: 1, POST: 2, PUT: 4, DELETE: 8 };
const fail = (res, status, code, field = null) => res.status(status).json({ code, field });
const missing = res => fail(res, 404, 'NOT_FOUND');

module.exports = function appDiversionsRouter ({
  isEnabled = () => require('../configs')().get('linuxAppDiversionEnabled', 'boolean') === true,
  organizations, getAccessTokenOrgList, getUserPermissions, service
} = {}) {
  const router = express.Router({ caseSensitive: true });
  let controller;
  router.use((req, res, next) => {
    if (!req.user) return fail(res, 401, 'UNAUTHORIZED');
    if (!isEnabled() || !bits[req.method]) return missing(res);
    next();
  });

  const handle = (operation, extra = []) => async (req, res) => {
    const bad = field => fail(res, 400, 'BAD_REQUEST', field);
    const query = req.query;
    const { accessToken, defaultOrg, defaultAccount, _id } = req.user;
    if (query.org !== undefined && typeof query.org !== 'string') return bad('org');
    const org = accessToken ? query.org?.toLowerCase() : String(defaultOrg?._id);
    if (!/^[a-f\d]{24}$/i.test(org)) return accessToken ? bad('org') : missing(res);
    if (!accessToken && query.org !== undefined && query.org !== org) return missing(res);
    for (const [key, value] of Object.entries(query)) {
      if (typeof value !== 'string' || (key !== 'org' && !extra.includes(key))) return bad(key);
    }
    if (['POST', 'PUT'].includes(req.method)) {
      if (!req.is('application/json')) return fail(res, 415, 'UNSUPPORTED_MEDIA_TYPE');
    } else if (Number(req.headers['content-length']) || req.headers['transfer-encoding'] ||
        Object.keys(req.body || {}).length) return bad(null);

    try {
      organizations ??= require('../models/organizations');
      getAccessTokenOrgList ??= require('../utils/membershipUtils').getAccessTokenOrgList;
      getUserPermissions ??= require('../models/membership').getUserPermissions;
      const doc = await organizations.findById(org);
      if (!_id || !defaultAccount?._id || !doc ||
          String(doc.account) !== String(defaultAccount._id)) {
        return missing(res);
      }
      const allowed = await getAccessTokenOrgList(req.user, accessToken ? org : null, true);
      if (!allowed.some(id => String(id) === org)) return missing(res);
      const perms = await getUserPermissions({
        ...req.user, _id, defaultAccount, defaultOrg: { _id: org, group: doc.group }
      });
      if (!(perms?.appDiversions & bits[req.method])) return fail(res, 403, 'FORBIDDEN');
      if (!controller) {
        service ??= new (require('../services/AppDiversionsService'))();
        controller = new Controller(service);
      }
      query.org ??= org;
      await controller.handle(operation, req, res);
    } catch (err) {
      return fail(res, 503, 'SERVICE_UNAVAILABLE');
    }
  };

  router.get('/', handle('list', ['device', 'limit', 'cursor']));
  router.post('/', handle('create'));
  router.get('/devices/:deviceId/status', handle('status'));
  router.get('/:id', handle('detail'));
  router.put('/:id', handle('replace'));
  router.delete('/:id', handle('remove', ['revision']));
  router.use((req, res) => missing(res));

  function handleParseError (err, req, res, next) {
    if (err.type === 'entity.parse.failed' || (err.status === 400 && err instanceof SyntaxError)) {
      if (!isEnabled()) return missing(res);
      return fail(res, 400, 'BAD_REQUEST');
    }
    next(err);
  }
  return [router, handleParseError];
};
