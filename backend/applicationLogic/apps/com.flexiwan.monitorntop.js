const Joi = require('joi');
const pick = require('lodash/pick');
const omit = require('lodash/omit');
const IApplication = require('../applicationsInterface');

const configSchema = Joi.object({
  serverPort: Joi.number().integer().min(1).max(65535),
  affinity: Joi.number().integer().min(0),
  adminPassword: Joi.string().allow('').max(128)
}).required();

const deviceSchema = Joi.object({
  interfaces: Joi.array().items(Joi.string().trim().strict()).min(1).max(16).unique().required()
}).required();

function findInterface (device, id) {
  return (device.interfaces || []).find(iface => iface.devId === id || iface.name === id);
}

function unknownInterface (device, id) {
  return `Unknown interface ${id} on device ${device.name || device._id}`;
}

class MonitorNtop extends IApplication {
  async pickAllowedFieldsOnly (configurationRequest) {
    return pick(configurationRequest, ['serverPort', 'affinity', 'adminPassword']);
  }

  async selectConfigurationParams (configuration) {
    return {
      ...omit(configuration, 'adminPassword'),
      adminPasswordConfigured: Boolean(configuration && configuration.adminPassword)
    };
  }

  async validateConfiguration (configurationRequest, application) {
    const { error } = configSchema.validate(configurationRequest);
    return { valid: !error, err: error ? error.message : '' };
  }

  async validateInstallRequest (application, device) {
    if (!String(application.configuration?.serverPort || '').trim()) {
      return { valid: false, err: 'NTOP-NG server port is not configured' };
    }
    return { valid: true, err: '' };
  }

  async validateDeviceConfigurationRequest (app, deviceConfiguration, deviceList = []) {
    const { error } = deviceSchema.validate(deviceConfiguration);
    if (error) return { valid: false, err: error.message };

    for (const device of deviceList) {
      const seen = new Set();
      for (const id of deviceConfiguration.interfaces) {
        const iface = findInterface(device, id);
        if (!iface) return { valid: false, err: unknownInterface(device, id) };

        const key = iface.devId || iface.name;
        if (seen.has(key)) {
          return {
            valid: false,
            err: `Duplicate interface ${id} on device ${device.name || device._id}`
          };
        }
        seen.add(key);
      }
    }
    return { valid: true, err: '' };
  }

  async getDeviceSpecificConfiguration (app, device, deviceConfiguration, idx) {
    const interfaces = deviceConfiguration.interfaces.map(id => {
      const iface = findInterface(device, id);
      if (!iface) throw new Error(unknownInterface(device, id));

      return {
        devId: iface.devId,
        ifName: iface.name,
        ifType: iface.deviceType === 'pppoe' ? 'pppoe' : String(iface.type || '').toLowerCase()
      };
    });
    return { interfaces };
  }

  async getParams (device, application, op) {
    if (op !== 'install' && op !== 'config') return { applicationParams: {} };

    const config = application.configuration || {};
    const entry = (device.applications || []).find(({ app }) =>
      String(app?._id || app) === String(application._id)
    );
    const params = {
      interfaces: entry?.configuration?.interfaces || [],
      serverPort: String(config.serverPort || '9000'),
      affinity: Number(config.affinity || 0)
    };
    if (config.adminPassword) params.adminPassword = config.adminPassword;
    return { applicationParams: params };
  }

  async getTasks (device, application, op, params) {
    const task = async (message, operation) => ({
      entity: 'agent',
      message,
      params: { ...params, ...await this.getParams(device, application, operation) }
    });

    switch (op) {
      case 'install':
        return [
          await task('add-app-install', 'install'),
          await task('add-app-config', 'config')
        ];
      case 'config':
        return [await task('add-app-config', 'config')];
      case 'uninstall':
        return [await task('remove-app-install', 'uninstall')];
      default:
        return [];
    }
  }

  async needToUpdatedDevices (oldConfig, newConfig) {
    return String(oldConfig?.serverPort) !== String(newConfig?.serverPort) ||
      Number(oldConfig?.affinity || 0) !== Number(newConfig?.affinity || 0) ||
      oldConfig?.adminPassword !== newConfig?.adminPassword;
  }

  async getApplicationSubnet (application) {
    return [];
  }
}

module.exports = MonitorNtop;
