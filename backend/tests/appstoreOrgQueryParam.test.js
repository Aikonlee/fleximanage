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
const openapiRouter = require('../utils/openapiRouter');

jest.mock('../services', () => ({ ApplicationsService: {} }));

const org = new ObjectId().toString();
const basePath = '/api/appstore/purchased/' + new ObjectId().toString();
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
    req.user = { perms: { applications: 0xf } };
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
