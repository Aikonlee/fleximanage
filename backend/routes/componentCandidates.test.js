/** @jest-environment node */
'use strict';

jest.mock('../models/users', () => ({
  serializeUser: () => jest.fn(),
  deserializeUser: () => jest.fn(),
  authenticate: () => jest.fn()
}));
jest.mock('../models/accounts', () => ({}));
jest.mock('../models/accesstokens', () => ({}));
jest.mock('../models/membership', () => ({}));
jest.mock('../utils/membershipUtils', () => ({}));
jest.mock('../tokens', () => ({}));
jest.mock('../configs', () => () => ({ get: () => 'test-secret' }));
jest.mock('../logging/logging', () => () => ({}));
jest.mock('../deviceLogic/dispatcher', () => {
  throw new Error('The component candidate routes must not load the device dispatcher');
});
jest.mock('../utils/deviceQueue', () => {
  throw new Error('The component candidate routes must not load the device queue');
});
jest.mock('../deviceLogic/ComponentCandidateService', () => {
  throw new Error('The default service must not load without verifier configuration on register');
});

jest.mock('../authenticate', () => {
  const auth = jest.requireActual('../authenticate');
  const users = {
    'Bearer user': { id: 'normal-user' },
    'Bearer token-admin': { id: 'token-admin', admin: true, accessToken: true },
    'Bearer admin': { id: 'admin-user', admin: true }
  };
  return {
    ...auth,
    verifyUserJWT (req, res, next) {
      req.user = users[req.get('authorization')];
      if (!req.user) return next(require('http-errors')(401));
      return next();
    }
  };
});

const express = require('express');
const mongoSanitize = require('express-mongo-sanitize');
const fs = require('fs');
const path = require('path');
const http = require('http');
const { Duplex } = require('stream');
const { verifyUserJWT } = require('../authenticate');
const createRouter = require('./componentCandidates');

const base = '/api/componentCandidates';
const deviceUuid = 'f72356a0-eca7-4448-a205-97cc358eb361';
const scheduledAt = '2030-01-20T18:30:00Z';
const routes = [
  ['GET', '', undefined],
  ['POST', '/register', { allowedDeviceUuids: [deviceUuid] }],
  ['POST', '/check', { deviceUuid }],
  ['POST', '/upgrade', { deviceUuid, expectedVersion: '6.6.7-1', allowDevice: true }],
  ['POST', '/schedule', { deviceUuid, scheduledAt }],
  ['POST', '/dispatch', { deviceUuid }],
  ['POST', '/pause', {}],
  ['POST', '/resume', {}]
];

const service = Object.fromEntries(
  [
    'read', 'register', 'check', 'upgradeDevice', 'schedule',
    'pause', 'resume', 'acquireLease', 'releaseLease', 'dispatch'
  ]
    .map(method => [method, jest.fn().mockResolvedValue({ operation: method })])
);
const validator = jest.fn((req, res) => res.sendStatus(501));

function makeApp (service) {
  const app = express();
  app.set('case sensitive routing', true);
  app.use(express.json());
  app.use(express.urlencoded({ extended: false }));
  app.use(mongoSanitize({
    onSanitize: ({ req, key }) => {
      if (key === 'body' || key === 'query') req.componentCandidateInputSanitized = true;
    }
  }));
  app.use(verifyUserJWT);
  app.use(base, createRouter({ service }));
  app.use(validator);
  app.use((err, req, res, next) => res.sendStatus(err.status || 500));
  return app;
}

let server;

beforeAll(() => {
  const names = [
    'COMPONENT_CANDIDATE_VERIFIER_PATH',
    'COMPONENT_CANDIDATE_KEYRING_PATH',
    'COMPONENT_CANDIDATE_PYTHON_PATH'
  ];
  const prior = names.map(name => process.env[name]);
  for (const name of names) delete process.env[name];

  const app = express();
  try {
    app.use('/unconfigured', makeApp());
  } finally {
    names.forEach((name, index) => {
      if (prior[index] !== undefined) process.env[name] = prior[index];
    });
  }
  app.use(makeApp(service));
  server = http.createServer(app);
});

beforeEach(() => jest.clearAllMocks());

async function request (
  method, suffix, body, token = 'admin', mount = base, type = 'application/json'
) {
  const headers = {};
  if (token) headers.authorization = `Bearer ${token}`;
  const payload = body === undefined ? undefined : JSON.stringify(body);
  if (payload !== undefined) {
    headers['content-type'] = type;
    headers['content-length'] = Buffer.byteLength(payload);
  }
  // Use Node's HTTP objects and real Express dispatch without binding a port.
  return new Promise((resolve, reject) => {
    let response = '';
    const socket = new Duplex({
      read () {},
      write (chunk, encoding, callback) {
        response += chunk.toString();
        callback();
      }
    });
    const req = new http.IncomingMessage(socket);
    req.method = method;
    req.url = mount + suffix;
    req.headers = headers;
    req.httpVersion = '1.1';
    req.httpVersionMajor = 1;
    req.httpVersionMinor = 1;
    req.complete = true;
    if (payload !== undefined) req.push(payload);
    req.push(null);

    const res = new http.ServerResponse(req);
    res.assignSocket(socket);
    res.on('error', reject);
    res.on('finish', () => {
      socket.destroy();
      resolve({ status: res.statusCode, body: response.split('\r\n\r\n')[1] });
    });
    server.emit('request', req, res);
  });
}

test('expressserver mounts candidate routes between JWT auth and OpenAPI validation', () => {
  const source = fs.readFileSync(path.join(__dirname, '../expressserver.js'), 'utf8');
  const authIndex = source.indexOf('this.app.use(auth.verifyUserJWT);');
  const mountIndex = source.indexOf(
    "this.app.use('/api/componentCandidates', require('./routes/componentCandidates')());"
  );
  const validatorIndex = source.indexOf('OpenApiValidator.middleware(');
  expect(authIndex).toBeGreaterThanOrEqual(0);
  expect(mountIndex).toBeGreaterThan(authIndex);
  expect(validatorIndex).toBeGreaterThan(mountIndex);
});

test.each([
  [null, 401],
  ['user', 403],
  ['token-admin', 403]
])('credential %s receives %i for all candidate routes', async (token, status) => {
  for (const [method, suffix, body] of routes) {
    expect((await request(method, suffix, body, token)).status).toBe(status);
  }
  for (const fn of Object.values(service)) expect(fn).not.toHaveBeenCalled();
  expect(validator).not.toHaveBeenCalled();
});

test('accepts an admin browser GET without a Content-Type header or a body', async () => {
  // An undefined body leaves both Content-Type and Content-Length unset.
  const result = await request('GET', '', undefined);
  expect(result.status).toBe(200);
  expect(JSON.parse(result.body)).toEqual({ operation: 'read' });
  expect(service.read).toHaveBeenCalledTimes(1);
});

test('admin can read, register, check, upgrade, schedule, dispatch, pause and resume', async () => {
  const methods = [
    'read', 'register', 'check', 'upgradeDevice', 'schedule',
    'dispatch', 'pause', 'resume'
  ];
  for (const [index, [method, suffix, body]] of routes.entries()) {
    const result = await request(method, suffix, body);
    expect(result.status).toBe(suffix === '/register' ? 201 : 200);
    expect(JSON.parse(result.body)).toEqual({ operation: methods[index] });
  }

  const actor = 'admin-user';
  expect(service.read).toHaveBeenCalledWith();
  expect(service.register).toHaveBeenCalledWith({ allowedDeviceUuids: [deviceUuid], actor });
  expect(service.check).toHaveBeenCalledWith({ deviceUuid, actor });
  expect(service.upgradeDevice).toHaveBeenCalledWith({
    deviceUuid,
    allowDevice: true,
    expectedVersion: '6.6.7-1',
    actor
  });
  expect(service.schedule).toHaveBeenCalledWith({
    deviceUuid, scheduledAt: new Date(scheduledAt), actor
  });
  expect(service.pause).toHaveBeenCalledWith({ actor });
  expect(service.resume).toHaveBeenCalledWith({ actor });
  expect(service.dispatch).toHaveBeenCalledWith({ deviceUuid, actor });
  for (const action of ['acquireLease', 'releaseLease']) {
    expect((await request('POST', `/${action}`, {})).status).toBe(404);
    expect(service[action]).not.toHaveBeenCalled();
  }
  expect((await request('PUT', '/schedule', {})).status).toBe(404);
  expect(validator).not.toHaveBeenCalled();
});

test.each([
  ['GET', '?version=6.6.7', undefined],
  ['GET', '', { actor: 'other-user' }],
  ['POST', '/register', {}],
  ['POST', '/register', { allowedDeviceUuids: [] }],
  ['POST', '/register', { allowedDeviceUuids: ['invalid'] }],
  ['POST', '/register', { allowedDeviceUuids: [deviceUuid, deviceUuid] }],
  ['POST', '/register', { allowedDeviceUuids: [deviceUuid], version: '6.6.7-1' }],
  ['POST', '/register', { allowedDeviceUuids: [deviceUuid], $version: '6.6.7-1' }],
  ['POST', '/check', {}],
  ['POST', '/check', { deviceUuid: 'invalid' }],
  ['POST', '/upgrade', {}],
  ['POST', '/upgrade', { deviceUuid, allowDevice: 'yes' }],
  ['POST', '/upgrade', { deviceUuid, allowDevice: true, extra: true }],
  ['POST', '/schedule', { deviceUuid }],
  ['POST', '/schedule', { deviceUuid, scheduledAt: '2030-02-30T18:30:00Z' }],
  ['POST', '/schedule', { deviceUuid, scheduledAt: 'tomorrow' }],
  ['POST', '/schedule', { deviceUuid, scheduledAt, targetVersion: '6.6.7-1' }],
  ['POST', '/dispatch', {}],
  ['POST', '/dispatch', { deviceUuid: 'invalid' }],
  ['POST', '/dispatch', { deviceUuid, extra: true }],
  ['POST', '/pause', { actor: 'other-user' }],
  ['POST', '/resume?$actor=other-user', {}],
  ['POST', '/resume', []]
])('rejects invalid input on %s %s before calling the service', async (method, suffix, body) => {
  expect((await request(method, suffix, body)).status).toBe(400);
  for (const fn of Object.values(service)) expect(fn).not.toHaveBeenCalled();
});

test('accepts a 24-character device ObjectId', async () => {
  const objectId = '6b0e512008fefa2565923d72';
  const result = await request('POST', '/dispatch', { deviceUuid: objectId });
  expect(result.status).toBe(200);
  expect(service.dispatch).toHaveBeenCalledWith({ deviceUuid: objectId, actor: 'admin-user' });
});

test.each([
  ['POST', '/register', { allowedDeviceUuids: ['6b0e512008fefa2565923d720'] }],
  ['POST', '/dispatch', { deviceUuid: '6B0E512008FEFA2565923D72' }]
])('rejects malformed device identifiers on %s %s', async (method, suffix, body) => {
  expect((await request(method, suffix, body)).status).toBe(400);
  for (const fn of Object.values(service)) expect(fn).not.toHaveBeenCalled();
});

test('default verifier options are absolute packaged paths', () => {
  const { hasExplicit, verifierOptions } = createRouter.resolveVerifierOptions({});
  expect(hasExplicit).toBe(false);
  for (const value of Object.values(verifierOptions)) {
    expect(typeof value).toBe('string');
    expect(path.isAbsolute(value)).toBe(true);
    expect(value.includes('\0')).toBe(false);
  }
  expect(fs.existsSync(verifierOptions.verifierPath)).toBe(true);
  expect(fs.existsSync(verifierOptions.keyringPath)).toBe(true);
  expect(verifierOptions.pythonPath).toBe('/usr/bin/python3');
});

test('explicit verifier paths win and are required for registration', () => {
  const explicit = createRouter.resolveVerifierOptions({
    COMPONENT_CANDIDATE_VERIFIER_PATH: '/tmp/verify_component.py',
    COMPONENT_CANDIDATE_KEYRING_PATH: '/tmp/keyring.gpg',
    COMPONENT_CANDIDATE_PYTHON_PATH: '/usr/bin/python3'
  });
  expect(explicit.hasExplicit).toBe(true);
  expect(explicit.verifierOptions).toBe(explicit.explicit);

  const partial = createRouter.resolveVerifierOptions({
    COMPONENT_CANDIDATE_VERIFIER_PATH: '/tmp/verify_component.py'
  });
  expect(partial.hasExplicit).toBe(false);
});

test('default registration fails closed without explicitly configured verifier paths', async () => {
  const result = await request('POST', '/register', { allowedDeviceUuids: [deviceUuid] },
    'admin', '/unconfigured' + base);
  expect(result.status).toBe(503);
});

test('rejects bodies of unsupported media types before calling the service', async () => {
  const result = await request('POST', '/pause', { extra: true }, 'admin', base, 'text/plain');
  expect(result.status).toBe(415);
  expect(service.pause).not.toHaveBeenCalled();
});

test('rejects a bodyless POST without Content-Type before calling the service', async () => {
  const result = await request('POST', '/pause', undefined);
  expect(result.status).toBe(415);
  expect(service.pause).not.toHaveBeenCalled();
});
