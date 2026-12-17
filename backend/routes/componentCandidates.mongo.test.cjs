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
const http = require('node:http');
const { Duplex } = require('node:stream');
const { randomUUID } = require('node:crypto');
const mongoose = require('mongoose');
const { verifyUserJWT } = require('../authenticate');
const createRouter = require('./componentCandidates');

const MONGO_URI = 'mongodb://127.0.0.1:27981/component_gate2_test?directConnection=true';
const requestedUri = process.env.COMPONENT_GATE2_MONGO_URI;

function requireIsolatedMongoUri (uri) {
  if (uri !== MONGO_URI) {
    throw new Error('Gate 2 integration requires the exact isolated Mongo URI');
  }
  return uri;
}

if (requestedUri !== undefined) requireIsolatedMongoUri(requestedUri);

const base = '/api/componentCandidates';
const allowed = 'f72356a0-eca7-4448-a205-97cc358eb361';
const outsider = 'd6429a4c-f714-47ac-9e3a-89538aca704d';
const scheduledAt = '2030-01-20T18:30:00.000Z';
const registration = { allowedDeviceUuids: [allowed] };
const pin = {
  packageName: 'flexiwan-agent',
  version: '6.6.7-2',
  sha256: 'b0881bbe94f8eccd681c31fa1305d92a94ab11448e83d27aec8c2bfac55871d6',
  debUrl: 'https://deb.opensource-opennetworking.org/current/pool/main/f/flexiwan-agent/' +
      'b0881bbe94f8eccd681c31fa1305d92a94ab11448e83d27aec8c2bfac55871d6/flexiwan-agent_amd64.deb'
};

// Fixed verifier stub. This suite does not run Python or verify APT signatures.
const verifierOptions = {
  verifierPath: '/unused/gate2/verify_component.py',
  keyringPath: '/unused/gate2/keyring.gpg',
  pythonPath: '/unused/gate2/python3'
};
const verifyCandidate = jest.fn(async options => {
  expect(options).toEqual(verifierOptions);
  return Object.freeze({
    package: pin.packageName,
    component_version: pin.version,
    sha256: pin.sha256,
    debUrl: pin.debUrl
  });
});

jest.doMock('../deviceLogic/ComponentReleaseVerifier', () => ({ verifyCandidate }));
jest.doMock('../mongoConns', () => {
  throw new Error('The integration test must inject its isolated Mongo connection');
});

function makeServer (onSanitize = () => {}) {
  const app = express();
  app.use(express.json());
  app.use(mongoSanitize({
    onSanitize: ({ req, key }) => {
      if (key === 'body' || key === 'query') req.componentCandidateInputSanitized = true;
      onSanitize(key, JSON.parse(JSON.stringify(req[key])));
    }
  }));
  app.use(verifyUserJWT);
  app.use(base, createRouter());
  app.use((err, req, res, next) => res.status(err.status || 500).json({ error: err.message }));
  return http.createServer(app);
}

async function request (
  server, method, suffix, body, token = 'admin'
) {
  const headers = {};
  if (token) headers.authorization = `Bearer ${token}`;
  const payload = body === undefined ? undefined : JSON.stringify(body);
  if (payload !== undefined) {
    headers['content-type'] = 'application/json';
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
    req.url = base + suffix;
    req.headers = headers;
    req.httpVersion = '1.1';
    req.httpVersionMajor = 1;
    req.httpVersionMinor = 1;
    req.complete = true;
    if (payload !== undefined) req.push(payload);
    req.push(null);

    const res = new http.ServerResponse(req);
    res.assignSocket(socket);
    res.on('error', err => {
      socket.destroy();
      reject(err);
    });
    res.on('finish', () => {
      socket.destroy();
      try {
        resolve({ status: res.statusCode, body: JSON.parse(response.split('\r\n\r\n')[1]) });
      } catch (err) {
        reject(err);
      }
    });
    server.emit('request', req, res);
  });
}

test('Mongo URI guard rejects alternate connection strings', () => {
  expect(requireIsolatedMongoUri(MONGO_URI)).toBe(MONGO_URI);
  for (const uri of [
    undefined, '', MONGO_URI + '&retryWrites=false', MONGO_URI.replace('127.0.0.1', 'localhost')
  ]) {
    expect(() => requireIsolatedMongoUri(uri)).toThrow('exact isolated Mongo URI');
  }
});

test.each([[null, 401], ['user', 403], ['token-admin', 403]])(
  'credential %s receives %i from every candidate route',
  async (token, status) => {
    const server = makeServer();
    for (const [method, path, body] of [
      ['GET', '', undefined],
      ['POST', '/register', registration],
      ['POST', '/schedule', { deviceUuid: allowed, scheduledAt }],
      ['POST', '/pause', {}],
      ['POST', '/resume', {}]
    ]) {
      expect((await request(server, method, path, body, token)).status).toBe(status);
    }
    expect(verifyCandidate).not.toHaveBeenCalled();
  }
);

test.each([
  ['POST', '/register', { ...registration, $version: 'other' }, 'body', registration],
  ['POST', '/schedule', { deviceUuid: { $ne: null }, scheduledAt },
    'body', { deviceUuid: {}, scheduledAt }],
  ['POST', '/resume?%24actor=other', {}, 'query', {}]
])('rejects sanitized %s %s input with 400', async (method, path, body, key, sanitized) => {
  const callback = jest.fn();
  const response = await request(makeServer(callback), method, path, body);
  expect(response.status).toBe(400);
  expect(callback).toHaveBeenCalledTimes(1);
  expect(callback).toHaveBeenCalledWith(key, sanitized);
  expect(verifyCandidate).not.toHaveBeenCalled();
});

const mongoTest = requestedUri === undefined ? test.skip : test;

mongoTest('admin manages the pinned candidate through HTTP and persists it in Mongo', async () => {
  const collectionName = 'componentCandidates_' + randomUUID().replace(/-/g, '');
  const connection = mongoose.createConnection(requireIsolatedMongoUri(requestedUri), {
    serverSelectionTimeoutMS: 3000,
    bufferCommands: false,
    autoCreate: false,
    autoIndex: false
  });
  let Model;
  try {
    await connection.asPromise();
    jest.doMock('../mongoConns', () => () => ({
      getMainDB: () => ({
        models: connection.models,
        model: (name, schema) => connection.model(name, schema, collectionName)
      })
    }));
    Model = require('../models/ComponentCandidate');
    expect(Model.db).toBe(connection);
    expect(Model.collection.name).toBe(collectionName);
    await Model.createCollection();

    const names = {
      COMPONENT_CANDIDATE_VERIFIER_PATH: verifierOptions.verifierPath,
      COMPONENT_CANDIDATE_KEYRING_PATH: verifierOptions.keyringPath,
      COMPONENT_CANDIDATE_PYTHON_PATH: verifierOptions.pythonPath
    };
    const previous = Object.fromEntries(Object.keys(names).map(key => [key, process.env[key]]));
    let server;
    try {
      Object.assign(process.env, names);
      server = makeServer();
    } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }

    const send = (method, path, body) => request(server, method, path, body);
    const stored = () => Model.collection.findOne({ _id: 'component-candidate' });
    expect((await send('GET', '')).status).toBe(404);
    const registered = await send('POST', '/register', registration);
    expect(registered.status).toBe(201);
    const initialState = {
      ...pin, ...registration, status: 'paused', revision: 0, targets: [], lease: null
    };
    expect(registered.body).toMatchObject(initialState);
    const original = await stored();
    expect(original).toMatchObject(initialState);
    expect(await send('GET', '')).toEqual({ status: 200, body: registered.body });

    expect((await send('POST', '/register', { allowedDeviceUuids: [outsider] })).status).toBe(409);
    expect((await send('POST', '/register', { ...registration, version: 'other' })).status)
      .toBe(400);
    expect(await send('POST', '/schedule', { deviceUuid: outsider, scheduledAt })).toEqual({
      status: 403, body: { error: 'Device UUID is not allowlisted' }
    });
    expect(await stored()).toEqual(original);
    expect(verifyCandidate).toHaveBeenCalledTimes(2);

    const target = { deviceUuid: allowed, scheduledAt };
    const schedule = await send('POST', '/schedule', target);
    expect(schedule.status).toBe(200);
    expect(schedule.body).toMatchObject({ targets: [target], status: 'paused', revision: 1 });
    expect(await stored()).toMatchObject({
      targets: [{ deviceUuid: allowed, scheduledAt: new Date(scheduledAt) }], revision: 1
    });

    for (const [path, status, revision] of [
      ['/resume', 'active', 2], ['/pause', 'paused', 3], ['/resume', 'active', 4]
    ]) {
      const response = await send('POST', path, {});
      expect(response.status).toBe(200);
      expect(response.body).toMatchObject({ status, revision });
      expect(await stored()).toMatchObject({ status, revision });
    }

    for (const path of ['/dispatch', '/acquireLease', '/releaseLease']) {
      expect((await send('POST', path, {})).status).toBe(404);
    }
    expect(await Model.collection.countDocuments()).toBe(1);
    const final = await stored();
    expect(final).toMatchObject({
      ...pin,
      ...registration,
      status: 'active',
      revision: 4,
      lease: null,
      targets: [{ deviceUuid: allowed, scheduledAt: new Date(scheduledAt) }]
    });
    expect(final.audit.map(({ action, actor }) => [action, actor])).toEqual(
      ['registered', 'scheduled', 'resumed', 'paused', 'resumed']
        .map(action => [action, 'admin-user'])
    );
    expect(await send('GET', '')).toEqual({ status: 200, body: JSON.parse(JSON.stringify(final)) });
  } finally {
    try {
      if (Model) {
        await Model.collection.drop().catch(err => {
          if (err.code !== 26) throw err; // Collection was never created.
        });
      }
    } finally {
      await connection.close();
    }
  }
}, 15000);
