const Controller = require('./Controller');

class TunnelsController {
  constructor (Service) {
    this.service = Service;
  }

  async tunnelsGET (request, response) {
    await Controller.handleRequest(request, response, this.service.tunnelsGET);
  }

  async tunnelsNotificationsPUT (request, response) {
    await Controller.handleRequest(request, response, this.service.tunnelsNotificationsPUT);
  }

  async tunnelsDELETE (request, response) {
    await Controller.handleRequest(request, response, this.service.tunnelsDELETE);
  }

  async tunnelsIdEndpointReprovisionPOST (request, response) {
    await Controller.handleRequest(
      request,
      response,
      this.service.tunnelsIdEndpointReprovisionPOST
    );
  }

  async tunnelsIdEndpointReprovisionRollbackPOST (request, response) {
    await Controller.handleRequest(
      request,
      response,
      this.service.tunnelsIdEndpointReprovisionRollbackPOST
    );
  }

  async tunnelsIdEndpointReprovisionGET (request, response) {
    await Controller.handleRequest(
      request,
      response,
      this.service.tunnelsIdEndpointReprovisionGET
    );
  }
}

module.exports = TunnelsController;
