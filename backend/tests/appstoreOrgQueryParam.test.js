/** @jest-environment node */
require('../tools/test-models-setup.cjs');
const fs = require('fs');
const path = require('path');
const express = require('express');
const YAML = require('yaml');
const OpenApiValidator = require('express-openapi-validator');
const { Types: { ObjectId } } = require('mongoose');
const Service = require('../services/Service');
const { ApplicationsService } = require('../services');
const applications = require('../models/applications');
const realService = require('../services/ApplicationsService');
const openapiRouter = require('../utils/openapiRouter');

jest.mock('../services', () => ({ ApplicationsService: {} }));

jest.mock('../models/applications', () => ({ findOne: jest.fn() }));
jest.mock('../deviceLogic/dispatcher', () => ({}));
jest.mock('../periodic/deviceStatus', () => () => ({}));
jest.mock('../applicationLogic/applications', () => () => ({
  selectConfigurationParams: (_, configuration) => configuration
}));

const org = new ObjectId().toString();
const appId = new ObjectId().toString();
const basePath = '/api/appstore/purchased/' + appId;
const action = {
  action: 'install',
  params: { deviceId: new ObjectId().toString(), interfaces: ['eth0'] }
};
let server;

beforeAll(async () => {
  const apiSpec = path.join(__dirname, '..', 'api', 'openapi.yaml');
  const { components } = YAML.parse(fs.readFileSync(apiSpec, 'utf8'));
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    req.user = {
      perms: { applications: 0xf },
      accessToken: true,
      tokenTo: 'organization',
      tokenOrganization: org,
      role: 'manager',
      defaultAccount: { organizations: [org] }
    };
    next();
  });
  app.use(OpenApiValidator.middleware({
    apiSpec,
    validateRequests: true,
    validateResponses: false
  }));
  app.use(openapiRouter(components.schemas));
  await new Promise((resolve, reject) => {
    server = app.listen(0, '127.0.0.1', resolve).on('error', reject);
  });
});

afterAll(() => new Promise(resolve => server.close(resolve)));

test.each([
  ['GET', '', 'appstorePurchasedIdGET', org],
  ['PUT', '', 'appstorePurchasedIdPUT', org, { serverPort: 9000 }],
  ['DELETE', '', 'appstorePurchasedIdDELETE', org],
  ['GET', '/status', 'appstorePurchasedIdStatusGet', org],
  ['POST', '/action', 'appstorePurchasedIdActionPOST', org, action],
  ['GET', '', 'appstorePurchasedIdGET', undefined]
])('%s /appstore/purchased/{id}%s forwards to %s with org %s',
  async (method, suffix, operation, expectedOrg, body = undefined) => {
    const handler = jest.fn(() => Service.successResponse({}));
    ApplicationsService[operation] = handler;
    const query = expectedOrg ? '?org=' + expectedOrg : '';
    const url = `http://127.0.0.1:${server.address().port}${basePath}${suffix}${query}`;
    const response = await fetch(url, {
      method,
      headers: { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    await response.text();
    expect(response.status).toBe(200);
    expect(handler).toHaveBeenCalledTimes(1);
    expect(handler.mock.calls[0][0].org).toBe(expectedOrg);
  });

describe('GET /appstore/purchased/{id} with an organization access token', () => {
  const notFound = { error: 'Application not found' };
  beforeAll(() => {
    ApplicationsService.appstorePurchasedIdGET = realService.appstorePurchasedIdGET;
    applications.findOne.mockImplementation(({ _id, org: { $in: orgList } }) => ({
      select: jest.fn().mockReturnThis(),
      populate: jest.fn().mockReturnThis(),
      lean: () => _id === appId && orgList.includes(org)
        ? {
            _id: appId,
            org,
            appStoreApp: { _id: new ObjectId(), identifier: 'test', versions: [] },
            configuration: {}
          }
        : null
    }));
  });

  test.each([
    ['accessible application', appId, org, 200, { _id: appId, org }],
    ['unknown application', new ObjectId().toString(), org, 404, notFound],
    ['foreign organization', appId, new ObjectId().toString(), 404, notFound],
    ['missing org', appId, undefined, 500, {
      error: 'Organization query parameter must be specified for this operation'
    }]
  ])('%s', async (_, id, requestedOrg, status, body) => {
    const query = requestedOrg ? '?org=' + requestedOrg : '';
    const url = `http://127.0.0.1:${server.address().port}/api/appstore/purchased/${id}${query}`;
    const response = await fetch(url, { headers: { Authorization: 'Bearer test-token' } });
    const result = { status: response.status, body: await response.json() };
    expect(result).toMatchObject({ status, body });
  });
});
