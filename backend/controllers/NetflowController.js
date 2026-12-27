const Controller = require('./Controller');

class NetflowController {
  constructor (service) {
    this.service = service;
  }

  async settingsGET (request, response) {
    // Mounted before OpenAPI validation. Controller.collectFiles requires a schema
    // even when the service reads the raw Express params and body itself.
    request.openapi ??= { schema: {} };
    await Controller.handleRequest(request, response, this.service.settingsGET);
  }

  async flowsGET (request, response) {
    request.openapi ??= { schema: {} };
    await Controller.handleRequest(request, response, this.service.flowsGET);
  }

  async settingsPUT (request, response) {
    request.openapi ??= { schema: {} };
    await Controller.handleRequest(request, response, this.service.settingsPUT);
  }
}

module.exports = NetflowController;
