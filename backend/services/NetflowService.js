const Service = require('./Service');
const Settings = require('../models/netflowSettings');
const {
  ACCEPTED_BUILDS, parseAdvertisement, isAcceptedBuild
} = require('../netflow/acceptedBuilds');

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

function timestamp (text) {
  if (typeof text !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(text)) return;
  const date = new Date(text);
  if (Number.isFinite(date.getTime()) && date.toISOString() === text) return date;
}

function parseCursor (text) {
  if (!/^[A-Za-z0-9_-]+$/.test(text)) return;
  try {
    const buffer = Buffer.from(text, 'base64url');
    if (buffer.toString('base64url') !== text) return;
    const value = JSON.parse(buffer.toString());
    const receivedAt = timestamp(value.receivedAt);
    if (receivedAt && Object.keys(value).length === 2 &&
        typeof value.id === 'string' && /^[a-f\d]{24}$/i.test(value.id)) {
      return { receivedAt, id: new (require('mongoose').Types.ObjectId)(value.id) };
    }
  } catch (err) {
    return undefined;
  }
}

class NetflowService {
  constructor ({
    model = Settings, devices = require('../models/devices').devices, flowsModel,
    now = () => new Date(), fetchAdvertisement = null, allowlist = ACCEPTED_BUILDS
  } = {}) {
    this.flowsModel = flowsModel;
    this.now = now;
    this.fetchAdvertisement = fetchAdvertisement;
    this.allowlist = allowlist;
    this.flowsGET = this.flowsGET.bind(this);
    this.model = model;
    this.devices = devices;
    this.settingsGET = this.settingsGET.bind(this);
    this.settingsPUT = this.settingsPUT.bind(this);
  }

  async scoped (request, operation) {
    const org = request.user.defaultOrg._id;
    const device = request.params.deviceId;
    try {
      const found = await this.devices.findOne({ _id: device, org }, { _id: 1, machineId: 1 });
      if (!found) {
        return reject(404, 'NOT_FOUND');
      }
      return await operation({ org, device }, found);
    } catch (err) {
      return reject(503, 'SERVICE_UNAVAILABLE');
    }
  }

  async flowsGET (_, request) {
    return this.scoped(request, async scope => {
      const bad = field => reject(400, 'BAD_REQUEST', field);
      for (const [key, value] of Object.entries(request.query)) {
        if (!['from', 'to', 'limit', 'cursor'].includes(key) || typeof value !== 'string') {
          return bad(key);
        }
      }
      const { from, to, limit = '100', cursor } = request.query;
      const start = timestamp(from);
      const end = timestamp(to);
      if (!start) return bad('from');
      if (!end || end <= start || end - start > 86400000) return bad('to');
      if (!/^[1-9]\d*$/.test(limit) || Number(limit) > 500) return bad('limit');
      const query = {
        ...scope, receivedAt: { $gte: start, $lt: end }, expiresAt: { $gt: this.now() }
      };
      if (cursor !== undefined) {
        const last = parseCursor(cursor);
        if (!last) return bad('cursor');
        query.$or = [
          { receivedAt: { $lt: last.receivedAt } },
          { receivedAt: last.receivedAt, _id: { $lt: last.id } }
        ];
      }
      this.flowsModel ??= require('../models/netflowFlows');
      const rows = await this.flowsModel.find(query).sort({ receivedAt: -1, _id: -1 })
        .limit(Number(limit) + 1).lean();
      const items = rows.slice(0, Number(limit)).map(row => {
        const { version, srcIp, dstIp, srcPort, dstPort, protocol, bytes, packets } = row;
        return {
          id: String(row._id),
          receivedAt: row.receivedAt.toISOString(),
          version,
          srcIp,
          dstIp,
          srcPort,
          dstPort,
          protocol,
          bytes,
          packets
        };
      });
      let nextCursor = null;
      if (rows.length > items.length) {
        const { receivedAt, id } = items[items.length - 1];
        nextCursor = Buffer.from(JSON.stringify({ receivedAt, id })).toString('base64url');
      }
      return Service.successResponse({ items, nextCursor });
    });
  }

  async settingsGET (_, request) {
    return this.scoped(request, async scope => representation(await this.model.findOne(scope)));
  }

  async canEnable (machineId, version) {
    if (typeof machineId !== 'string' || !machineId.trim()) return false;
    try {
      let ad;
      if (this.fetchAdvertisement !== null) {
        ad = await this.fetchAdvertisement(machineId);
      } else {
        const connections = require('../websocket/Connections')();
        const sender = require('../netflow/wiring').createNetflowDeviceSender({ connections });
        ad = await sender.fetchAdvertisement(machineId);
      }
      const parsed = parseAdvertisement(ad?.netflow !== undefined ? ad : { netflow: ad });
      return parsed && parsed.versions.includes(version) && isAcceptedBuild({
        agentBuild: parsed.agentBuild, vppBuild: parsed.vppBuild, version
      }, this.allowlist);
    } catch (err) {
      return false;
    }
  }

  async settingsPUT (_, request) {
    return this.scoped(request, async (scope, device) => {
      const invalid = validate(request.body);
      if (invalid) return invalid;
      const { revision, ...settings } = request.body;
      if (settings.enabled && !await this.canEnable(device.machineId, settings.version)) {
        return reject(409, 'EXPORT_UNAVAILABLE');
      }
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
