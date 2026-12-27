'use strict';

const express = require('express');

module.exports = function networkAnalyticsRouter ({
  service,
  isEnabled = () => require('../configs')().get('networkAnalyticsEnabled', 'boolean') === true,
  verifyPermission = require('../authenticate').verifyPermission,
  devicesModel,
  getAccessTokenOrgList
} = {}) {
  const router = express.Router({ caseSensitive: true });
  let controller;

  router.use((req, res, next) => {
    if (!req.user) return res.status(401).json({ code: 'UNAUTHORIZED' });
    if (!isEnabled()) return res.status(404).json({ code: 'NOT_FOUND' });
    if (req.method !== 'GET') return res.status(404).json({ code: 'NOT_FOUND' });
    next();
  });

  router.get('/series', verifyPermission('devices', 'get'), async (req, res) => {
    if (Number(req.headers['content-length']) || req.headers['transfer-encoding'] ||
        Object.keys(req.body || {}).length) {
      return res.status(400).json({ code: 'BAD_REQUEST' });
    }
    try {
      if (!controller) {
        if (!service) {
          const NetworkAnalyticsService = require('../services/NetworkAnalyticsService');
          service = new NetworkAnalyticsService({ devicesModel, getAccessTokenOrgList });
        }
        const NetworkAnalyticsController = require('../controllers/NetworkAnalyticsController');
        controller = new NetworkAnalyticsController(service);
      }
      return await controller.seriesGET(req, res);
    } catch (err) {
      return res.status(503).json({ code: 'SERVICE_UNAVAILABLE' });
    }
  });

  router.use((req, res) => res.status(404).json({ code: 'NOT_FOUND' }));

  function handleParseError (err, req, res, next) {
    if (err.type === 'entity.parse.failed' || (err.status === 400 && err instanceof SyntaxError)) {
      return res.status(400).json({ code: 'BAD_REQUEST' });
    }
    next(err);
  }
  return [router, handleParseError];
};
