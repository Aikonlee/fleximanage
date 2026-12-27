const Controller = require('./Controller');

class AppDiversionsController {
  constructor (service) {
    this.service = service;
  }

  async handle (operation, request, response) {
    request.openapi ??= { schema: {} };
    await Controller.handleRequest(request, response, () => this.service.run(operation, request));
  }
}

module.exports = AppDiversionsController;
