const Controller = require('./Controller');

class NetworkAnalyticsController {
  constructor (service) {
    this.service = service;
  }

  async seriesGET (request, response) {
    request.openapi ??= { schema: {} };
    await Controller.handleRequest(request, response, this.service.seriesGET);
  }
}

module.exports = NetworkAnalyticsController;
