'use strict';

const express = require('express');
const createError = require('http-errors');
const NetflowController = require('../controllers/NetflowController');

module.exports = function netflowRouter ({
  service, devices,
  isEnabled = () => require('../configs')().get('netflowEnabled', 'boolean') === true,
  getUserPermissions, organizations
} = {}) {
  const router = express.Router({ caseSensitive: true });
  const flowsPath = '/devices/:deviceId/flows';
  let controller;

  router.use((req, res, next) => {
    if (!req.user) return res.status(401).json({ code: 'UNAUTHORIZED', field: null });
    if (!isEnabled() || !['GET', 'PUT'].includes(req.method)) return next(createError(404));
    next();
  });

  async function handleRequest (req, res) {
    const fail = (status, code, field = null) => res.status(status).json({ code, field });
    const { _id, defaultAccount, defaultOrg } = req.user;
    if (!_id || !defaultAccount?._id || !defaultOrg?._id) return fail(403, 'FORBIDDEN');
    try {
      organizations ??= require('../models/organizations');
      getUserPermissions ??= require('../models/membership').getUserPermissions;
      const org = await organizations.findById(defaultOrg._id);
      if (!org || String(org.account) !== String(defaultAccount._id)) return fail(403, 'FORBIDDEN');
      const permissions = await getUserPermissions({
        ...req.user, _id, defaultAccount, defaultOrg: { _id: defaultOrg._id, group: org.group }
      });
      const bit = req.method === 'GET' ? 1 : 4;
      if (!(permissions?.netflow & bit)) return fail(403, 'FORBIDDEN');
    } catch (err) {
      return fail(503, 'SERVICE_UNAVAILABLE');
    }

    if (!/^[a-f\d]{24}$/i.test(req.params.deviceId)) return fail(400, 'BAD_REQUEST', 'deviceId');
    const flows = req.route.path === flowsPath;
    if ((!flows && Object.keys(req.query).length) ||
        Object.keys(req.body || {}).some(key => ['org', 'account'].includes(key))) {
      return fail(400, 'BAD_REQUEST');
    }
    if (req.method === 'GET') {
      if (Number(req.headers['content-length']) || req.headers['transfer-encoding'] ||
          Object.keys(req.body || {}).length) return fail(400, 'BAD_REQUEST');
    } else if (!req.is('application/json')) {
      return fail(415, 'UNSUPPORTED_MEDIA_TYPE');
    }
    // Keep model registration behind the gate, including during server startup.
    try {
      if (!controller) {
        if (!service) {
          const NetflowService = require('../services/NetflowService');
          service = new NetflowService({ devices });
        }
        controller = new NetflowController(service);
      }
      return await controller[flows ? 'flowsGET' : 'settings' + req.method](req, res);
    } catch (err) {
      return fail(503, 'SERVICE_UNAVAILABLE');
    }
  }

  const path = '/devices/:deviceId/settings';
  router.get(flowsPath, handleRequest);
  router.get(path, handleRequest);
  router.put(path, handleRequest);
  router.use((req, res, next) => next(createError(404)));
  router.use((err, req, res, next) => {
    if (err.status !== 404) return next(err);
    res.status(404).json({ code: 'NOT_FOUND', field: null });
  });
  // The app parses JSON before dispatching to this router.
  function handleParseError (err, req, res, next) {
    if (err.type === 'entity.parse.failed' || (err.status === 400 && err instanceof SyntaxError)) {
      return res.status(400).json({ code: 'BAD_REQUEST', field: null });
    }
    next(err);
  }
  return [router, handleParseError];
};
