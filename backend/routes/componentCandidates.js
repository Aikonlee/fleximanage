'use strict';

const express = require('express');
const createError = require('http-errors');
const Joi = require('joi');
const path = require('path');
const { isAbsolute } = path;
const { verifyAdmin } = require('../authenticate');

const RELEASE_VERIFIER_DIR = path.join(__dirname, '..', 'deviceLogic', 'component-release');
const RELEASE_VERIFIER_OPTIONS = Object.freeze({
  verifierPath: path.join(RELEASE_VERIFIER_DIR, 'verify_component.py'),
  keyringPath: path.join(RELEASE_VERIFIER_DIR, 'pinned-release-key.gpg'),
  pythonPath: '/usr/bin/python3'
});

function resolveVerifierOptions (env = process.env) {
  const explicit = {
    verifierPath: env.COMPONENT_CANDIDATE_VERIFIER_PATH,
    keyringPath: env.COMPONENT_CANDIDATE_KEYRING_PATH,
    pythonPath: env.COMPONENT_CANDIDATE_PYTHON_PATH
  };
  const hasExplicit = Object.values(explicit).every(value =>
    typeof value === 'string' && isAbsolute(value) && !value.includes('\0')
  );
  return {
    explicit,
    hasExplicit,
    verifierOptions: hasExplicit ? explicit : RELEASE_VERIFIER_OPTIONS
  };
}

const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const OBJECT_ID = /^[a-f0-9]{24}$/;
const DEVICE_ID = new RegExp(`^(?:${UUID.source}|${OBJECT_ID.source})$`);
const uuid = Joi.string().pattern(DEVICE_ID);
const empty = Joi.object().keys({});
const register = Joi.object({
  allowedDeviceUuids: Joi.array().items(uuid).min(1).unique().required()
});
const schedule = Joi.object({
  deviceUuid: uuid.required(),
  scheduledAt: Joi.string().pattern(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/)
    .custom((value, helpers) => {
      const date = new Date(value);
      const canonical = value.includes('.') ? value : value.replace(/Z$/, '.000Z');
      return Number.isFinite(date.getTime()) && date.toISOString() === canonical
        ? date
        : helpers.error('date.format', { format: 'ISO 8601 UTC' });
    }).required()
});
const dispatch = Joi.object({
  deviceUuid: uuid.required()
});
const check = Joi.object({
  deviceUuid: uuid.required()
});
const upgrade = Joi.object({
  deviceUuid: uuid.required(),
  expectedVersion: Joi.string().max(128).required(),
  allowDevice: Joi.boolean().default(false)
});

function createService (verifierOptions) {
  const ComponentCandidateService = require('../deviceLogic/ComponentCandidateService');
  const ComponentUpgradeService = require('../deviceLogic/ComponentUpgradeService');
  const model = require('../models/ComponentCandidate');
  const service = new ComponentCandidateService({ model, verifierOptions });

  const createUpgradeService = () => {
    const configs = require('../configs')();
    const devices = require('../models/devices').devices;
    const deviceQueues = require('../utils/deviceQueue')(
      configs.get('kuePrefix'), configs.get('redisUrl')
    );
    return new ComponentUpgradeService({
      candidateService: service,
      devices,
      deviceQueues,
      verifierOptions,
      agentSupportsComponentInstall:
        process.env.COMPONENT_INSTALL_SUPPORTED === 'true'
    });
  };

  return {
    async read () {
      const state = await service.read();
      if (!state) throw createError(404, 'Component candidate is not registered');
      return state;
    },
    async register (input) {
      try {
        return await service.register(input);
      } catch (err) {
        if (err.code === 11000) throw createError(409, 'Component candidate is already registered');
        throw err;
      }
    },
    schedule: input => service.schedule(input),
    pause: input => service.pause(input),
    resume: input => service.resume(input),
    async check (input) {
      return createUpgradeService().check(input);
    },
    async upgradeDevice (input) {
      return createUpgradeService().upgradeDevice(input);
    },
    async dispatch (input) {
      const ComponentDispatchService = require('../deviceLogic/ComponentDispatchService');
      const configs = require('../configs')();
      const deviceQueues = require('../utils/deviceQueue')(
        configs.get('kuePrefix'), configs.get('redisUrl')
      );
      const { devices } = require('../models/devices');
      const dispatchService = new ComponentDispatchService({
        candidateService: service,
        deviceQueues,
        devices,
        agentSupportsComponentInstall:
          process.env.COMPONENT_INSTALL_SUPPORTED === 'true'
      });
      return dispatchService.dispatch(input);
    }
  };
}

module.exports = function componentCandidatesRouter ({ service } = {}) {
  const router = express.Router({ caseSensitive: true });
  const { explicit, hasExplicit, verifierOptions } = resolveVerifierOptions();
  let candidateService = service;
  router.use(verifyAdmin);

  function handle (schema, operation, status = 200) {
    return async (req, res, next) => {
      try {
        if (operation !== 'read' && !req.is('application/json')) {
          throw createError(415, 'Component candidate requests require JSON');
        }
        const { error, value } = schema.validate(req.body === undefined ? {} : req.body, {
          convert: false
        });
        if (error || Object.keys(req.query).length || req.componentCandidateInputSanitized) {
          throw createError(400, 'Invalid component candidate request');
        }

        if (operation === 'read') {
          candidateService ??= createService(verifierOptions);
          return res.status(status).json(await candidateService.read());
        }

        const actor = String(req.user.id ?? req.user._id ?? '');
        if (!actor.trim()) throw createError(403, 'An authenticated user ID is required');
        if (operation === 'register' && !service && !hasExplicit) {
          throw createError(503, 'Component candidate verifier is not configured');
        }
        if (operation === 'register' && !service) {
          requireVerifierPaths(explicit);
        }
        candidateService ??= createService(verifierOptions);
        return res.status(status).json(await candidateService[operation]({ ...value, actor }));
      } catch (err) {
        return next(err);
      }
    };
  }

  router.get('/', handle(empty, 'read'));
  router.post('/register', handle(register, 'register', 201));
  router.post('/check', handle(check, 'check'));
  router.post('/upgrade', handle(upgrade, 'upgradeDevice'));
  router.post('/schedule', handle(schedule, 'schedule'));
  router.post('/dispatch', handle(dispatch, 'dispatch'));
  router.post('/pause', handle(empty, 'pause'));
  router.post('/resume', handle(empty, 'resume'));
  router.use((req, res, next) => next(createError(404)));
  return router;
};

module.exports.resolveVerifierOptions = resolveVerifierOptions;

function requireVerifierPaths (verifierOptions) {
  for (const path of Object.values(verifierOptions)) {
    if (!path || !isAbsolute(path) || path.includes('\0')) {
      throw createError(503, 'Component candidate verifier is not configured');
    }
  }
}
