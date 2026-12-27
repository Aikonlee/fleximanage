const crypto = require('crypto');
const mongoose = require('mongoose');
const Service = require('./Service');

const PARAMS = new Set([
  'org', 'scope', 'metric', 'device', 'interface', 'tunnel', 'app',
  'from', 'to', 'interval', 'limit', 'cursor'
]);
const SCOPES = ['org', 'device', 'interface', 'tunnel', 'health', 'application'];
const OBJECT_ID = /^[a-f\d]{24}$/i;
const INTEGER = /^(0|[1-9]\d*)$/;

function reject (status, code, field) {
  const payload = { code };
  if (field !== undefined) payload.field = field;
  return Service.rejectResponse(payload, status);
}

function literalKey (value) {
  return typeof value === 'string' && Buffer.byteLength(value, 'utf8') >= 1 &&
    Buffer.byteLength(value, 'utf8') <= 128 && [...value].every(char => {
    const code = char.codePointAt(0);
    return code >= 32 && code !== 127;
  });
}

function canonical (value) {
  return JSON.stringify(value);
}

class NetworkAnalyticsService {
  constructor ({
    model, devicesModel,
    getAccessTokenOrgList,
    now = () => Math.floor(Date.now() / 1000),
    config = require('../configs')()
  } = {}) {
    this.model = model;
    this.devicesModel = devicesModel;
    this.getAccessTokenOrgList = getAccessTokenOrgList;
    this.now = now; // Clock returns UTC epoch seconds.
    this.config = config;
    this.seriesGET = this.seriesGET.bind(this);
  }

  currentSeconds () {
    const value = this.now();
    return value instanceof Date ? Math.floor(value.getTime() / 1000) : value;
  }

  setting (name, fallback) {
    if (typeof this.config?.get === 'function') {
      const type = name === 'networkAnalyticsEnabled' ? 'boolean' : 'string';
      return this.config.get(name, type) ?? fallback;
    }
    return this.config?.[name] ?? fallback;
  }

  cursorSecret () {
    return this.setting('networkAnalyticsCursorSecret',
      this.setting('userTokenSecretKey', 'CHANGE_ME_IN_PRODUCTION'));
  }

  createCursor (filters, caller, lastStart, now) {
    const payload = {
      filters,
      caller,
      lastStart,
      expiresAt: now + 900
    };
    const encoded = Buffer.from(canonical(payload)).toString('base64url');
    const signature = crypto.createHmac('sha256', this.cursorSecret())
      .update(encoded).digest('base64url');
    return encoded + '.' + signature;
  }

  readCursor (cursor, filters, caller, now) {
    if (typeof cursor !== 'string' || Buffer.byteLength(cursor, 'utf8') > 2048) return null;
    const [encoded, signature, ...rest] = cursor.split('.');
    if (!encoded || !signature || rest.length || !/^[A-Za-z0-9_-]+$/.test(encoded) ||
        !/^[A-Za-z0-9_-]{43}$/.test(signature)) return null;
    let supplied;
    try {
      supplied = Buffer.from(signature, 'base64url');
      if (supplied.toString('base64url') !== signature) return null;
      const expected = crypto.createHmac('sha256', this.cursorSecret())
        .update(encoded).digest();
      if (supplied.length !== expected.length ||
          !crypto.timingSafeEqual(supplied, expected)) return null;
      const body = Buffer.from(encoded, 'base64url').toString('utf8');
      if (Buffer.from(body).toString('base64url') !== encoded) return null;
      const payload = JSON.parse(body);
      if (canonical(payload) !== body ||
          Object.keys(payload).join(',') !== 'filters,caller,lastStart,expiresAt' ||
          canonical(payload.filters) !== canonical(filters) ||
          canonical(payload.caller) !== canonical(caller) ||
          !Number.isSafeInteger(payload.lastStart) ||
          payload.lastStart < filters.from || payload.lastStart >= filters.to ||
          !Number.isSafeInteger(payload.expiresAt) || payload.expiresAt <= now) return null;
      return payload.lastStart;
    } catch (err) {
      return null;
    }
  }

  async seriesGET (_, request) {
    if (this.setting('networkAnalyticsEnabled', false) !== true) return reject(404, 'NOT_FOUND');
    if (!request.user) return reject(401, 'UNAUTHORIZED');
    const bad = field => reject(400, 'BAD_REQUEST', field);
    const query = request.query || {};
    for (const [key, value] of Object.entries(query)) {
      if (!PARAMS.has(key) || typeof value !== 'string') return bad(key);
    }

    const { org, scope, metric, device, interface: interfaceKey, tunnel, app } = query;
    if (!org || !OBJECT_ID.test(org)) return bad('org');
    if (!scope || !SCOPES.includes(scope)) return bad('scope');
    const metrics = this.model?.METRICS_BY_SCOPE ||
      require('../models/analytics/networkAnalyticsRollup').METRICS_BY_SCOPE;
    if (!metric || !metrics[scope]?.includes(metric)) return bad('metric');

    const requiredSelectors = {
      org: [],
      device: ['device'],
      interface: ['device', 'interface'],
      tunnel: ['device', 'tunnel'],
      health: ['device'],
      application: ['device', 'app']
    };
    const selectorValues = { device, interface: interfaceKey, tunnel, app };
    for (const key of Object.keys(selectorValues)) {
      const required = requiredSelectors[scope].includes(key);
      const present = Object.prototype.hasOwnProperty.call(query, key);
      if (required !== present) return bad(key);
      if (present && (key === 'device'
        ? !OBJECT_ID.test(selectorValues[key])
        : !literalKey(selectorValues[key]))) return bad(key);
    }

    const from = query.from;
    const to = query.to;
    if (from === undefined || !INTEGER.test(from)) return bad('from');
    if (to === undefined || !INTEGER.test(to)) return bad('to');
    if (query.interval !== '300' && query.interval !== '3600') return bad('interval');
    const start = Number(from);
    const end = Number(to);
    const interval = Number(query.interval);
    const now = this.currentSeconds();
    if (!Number.isSafeInteger(now) || !Number.isSafeInteger(start) || start < 0) return bad('from');
    if (!Number.isSafeInteger(end) || start >= end ||
        end > now) return bad('to');
    if (start % interval !== 0 || end % interval !== 0) {
      return bad(start % interval ? 'from' : 'to');
    }
    const maximumSpan = interval === 300 ? 86400 : 2592000;
    if (end - start > maximumSpan) return bad('to');

    const retention = this.model?.RETENTION_SECONDS ||
      require('../models/analytics/networkAnalyticsRollup').RETENTION_SECONDS;
    if (start + interval + retention[interval] <= now) return bad('from');

    const limitText = query.limit === undefined ? '200' : query.limit;
    if (!/^[1-9]\d*$/.test(limitText) || Number(limitText) > 500) return bad('limit');
    const limit = Number(limitText);
    if (query.cursor !== undefined && Buffer.byteLength(query.cursor, 'utf8') > 2048) {
      return bad('cursor');
    }

    let subject = '';
    if (scope === 'interface') subject = interfaceKey.replaceAll('.', ':');
    else if (scope === 'tunnel') subject = tunnel;
    else if (scope === 'application') subject = app;
    const deviceId = device ? device.toLowerCase() : null;
    const normalizedOrg = org.toLowerCase();
    const filters = {
      org: normalizedOrg,
      scope,
      device: deviceId,
      subject,
      metric,
      from: start,
      to: end,
      interval,
      limit
    };
    const caller = { user: String(request.user._id || ''), org: normalizedOrg };
    if (!caller.user) return reject(401, 'UNAUTHORIZED');
    let lastStart;
    if (query.cursor !== undefined) {
      lastStart = this.readCursor(query.cursor, filters, caller, now);
      if (lastStart === null) return bad('cursor');
    }

    let deviceObjectId = null;
    try {
      this.getAccessTokenOrgList ??=
        require('../utils/membershipUtils').getAccessTokenOrgList;
      const orgList = await this.getAccessTokenOrgList(request.user, normalizedOrg, true);
      if (!Array.isArray(orgList) ||
          !orgList.some(id => String(id).toLowerCase() === normalizedOrg)) {
        return reject(404, 'NOT_FOUND');
      }
      if (deviceId) {
        deviceObjectId = new mongoose.Types.ObjectId(deviceId);
        this.devicesModel ??= require('../models/devices').devices;
        const found = await this.devicesModel.findOne({
          _id: deviceObjectId,
          org: new mongoose.Types.ObjectId(normalizedOrg)
        });
        if (!found) return reject(404, 'NOT_FOUND');
      }
    } catch (err) {
      return reject(503, 'SERVICE_UNAVAILABLE');
    }

    const range = { $gte: start, $lt: end };
    if (lastStart !== undefined) range.$gt = lastStart;
    const match = {
      org: new mongoose.Types.ObjectId(normalizedOrg),
      scope,
      device: deviceObjectId,
      subject,
      metric,
      interval,
      start: range,
      expiresAt: { $gt: new Date(now * 1000) }
    };
    try {
      this.model ??= require('../models/analytics/networkAnalyticsRollup');
      const fetched = await this.model.find(match).sort({ start: 1 }).limit(limit + 1).lean();
      const rows = fetched.filter(row => {
        const expiry = row.expiresAt instanceof Date
          ? row.expiresAt.getTime()
          : new Date(row.expiresAt).getTime();
        return String(row.org).toLowerCase() === normalizedOrg &&
          row.scope === scope &&
          (deviceId === null
            ? row.device == null
            : String(row.device).toLowerCase() === deviceId) &&
          row.subject === subject && row.metric === metric && row.interval === interval &&
          Number.isSafeInteger(row.start) && row.start >= start && row.start < end &&
          (lastStart === undefined || row.start > lastStart) && expiry > now * 1000 &&
          Number.isFinite(row.sum) && Number.isSafeInteger(row.count) && row.count > 0 &&
          Number.isFinite(row.min) && Number.isFinite(row.max);
      }).sort((a, b) => a.start - b.start);
      const hasMore = rows.length > limit;
      const selected = rows.slice(0, limit);
      const points = selected.map(row => ({
        start: row.start,
        mean: row.sum / row.count,
        min: row.min,
        max: row.max,
        count: row.count
      }));
      const nextCursor = hasMore
        ? this.createCursor(filters, caller, selected[selected.length - 1].start, now)
        : null;
      return Service.successResponse({
        org: normalizedOrg,
        scope,
        device: deviceId,
        subject,
        metric,
        from: start,
        to: end,
        interval,
        points,
        nextCursor
      });
    } catch (err) {
      return reject(503, 'SERVICE_UNAVAILABLE');
    }
  }
}

module.exports = NetworkAnalyticsService;
