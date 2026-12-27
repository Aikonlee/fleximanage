const Service = require('./Service');
const Settings = require('../models/netflowSettings');

const defaults = {
  enabled: false,
  collectorIp: null,
  collectorPort: 2055,
  version: 9,
  revision: 0,
  state: 'unconfigured',
  appliedRevision: 0,
  checkedAt: null,
  leaseUntil: null,
  errorCode: null
};

function representation (row) {
  const result = { ...defaults };
  for (const key of Object.keys(result)) result[key] = row?.[key] ?? defaults[key];
  return Service.successResponse(result);
}

function reject (status, code, field = null) {
  const payload = { code, field };
  // Controller.sendResponse serializes the entire rejection unless payload is set.
  return { ...Service.rejectResponse(payload, status), payload };
}

const fields = ['enabled', 'collectorIp', 'collectorPort', 'version', 'revision'];

function validate (body) {
  if (!body || typeof body !== 'object' || Array.isArray(body) ||
      Object.keys(body).length !== fields.length ||
      !fields.every(key => Object.prototype.hasOwnProperty.call(body, key))) {
    return reject(400, 'BAD_REQUEST');
  }
  const { enabled, collectorIp, collectorPort, version, revision } = body;
  if (typeof enabled !== 'boolean') return reject(400, 'BAD_REQUEST', 'enabled');
  if (!Settings.isCollectorIp(collectorIp)) return reject(400, 'BAD_REQUEST', 'collectorIp');
  if (!Number.isInteger(collectorPort) || collectorPort < 1 || collectorPort > 65535) {
    return reject(400, 'INVALID_PORT', 'collectorPort');
  }
  if (!Number.isInteger(version)) return reject(400, 'BAD_REQUEST', 'version');
  if (![5, 9, 10].includes(version)) return reject(400, 'UNSUPPORTED_VERSION', 'version');
  if (!Number.isSafeInteger(revision) || revision < 0) {
    return reject(400, 'BAD_REQUEST', 'revision');
  }
}

class NetflowService {
  constructor ({ model = Settings, devices = require('../models/devices').devices } = {}) {
    this.model = model;
    this.devices = devices;
    this.settingsGET = this.settingsGET.bind(this);
    this.settingsPUT = this.settingsPUT.bind(this);
  }

  async scoped (request, operation) {
    const org = request.user.defaultOrg._id;
    const device = request.params.deviceId;
    try {
      if (!await this.devices.findOne({ _id: device, org }, { _id: 1 })) {
        return reject(404, 'NOT_FOUND');
      }
      return await operation({ org, device });
    } catch (err) {
      return reject(503, 'SERVICE_UNAVAILABLE');
    }
  }

  async settingsGET (_, request) {
    return this.scoped(request, async scope => representation(await this.model.findOne(scope)));
  }

  async settingsPUT (_, request) {
    return this.scoped(request, async scope => {
      const invalid = validate(request.body);
      if (invalid) return invalid;
      const { revision, ...settings } = request.body;
      // Only disabled drafts can be staged until binding and capability checks exist.
      if (settings.enabled) return reject(409, 'EXPORT_UNAVAILABLE');
      const conflict = () => reject(409, 'REVISION_CONFLICT');
      if (revision === 0) {
        try {
          return representation(await this.model.create({ ...scope, ...settings }));
        } catch (err) {
          if (err.code === 11000) return conflict();
          throw err;
        }
      }
      if (revision === Number.MAX_SAFE_INTEGER) return conflict();
      const saved = await this.model.findOneAndUpdate({ ...scope, revision }, {
        $set: { ...settings, state: 'pending' },
        $inc: { revision: 1 },
        $unset: { errorCode: '', leaseUntil: '' }
      }, { new: true, runValidators: true });
      return saved ? representation(saved) : conflict();
    });
  }
}

module.exports = NetflowService;
