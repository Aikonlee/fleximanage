'use strict';

const { createHmac, timingSafeEqual } = require('crypto');
const Policy = require('../models/appDiversions');
const Service = require('./Service');

const isId = v => typeof v === 'string' && /^[a-f\d]{24}$/i.test(v);
const isObject = v => v && typeof v === 'object' && !Array.isArray(v);
const error = (code, name, field = null) => ({ code, payload: { code: name, field } });
const bad = field => error(400, 'BAD_REQUEST', field);
const missing = () => error(404, 'NOT_FOUND');
const conflict = () => error(409, 'REVISION_CONFLICT', 'revision');
const success = (payload, code = 200) => Service.successResponse(payload, code);

function invalidField (body, replacing, org) {
  if (!isObject(body)) return null;
  const fields = ['name', 'enabled', 'device', 'subject', 'match', 'egress'];
  if (replacing) fields.push('org', 'revision');
  for (const key of Object.keys(body)) if (!fields.includes(key)) return key;
  if (replacing && (!Number.isSafeInteger(body.revision) || body.revision < 1)) return 'revision';
  if (body.org !== undefined && (!isId(body.org) || body.org.toLowerCase() !== org)) return 'org';
  if (!isId(body.device)) return 'device';
  if (typeof body.name !== 'string') return 'name';
  if (body.enabled !== undefined && typeof body.enabled !== 'boolean') return 'enabled';
  // Check wire types before Mongoose can coerce strings, arrays or numbers.
  const { subject, match, egress } = body;
  if (!isObject(subject) || !isId(subject.application)) return 'subject';
  if (!isObject(match) || !isObject(match.ports)) return 'match';
  if (!isObject(egress) || (egress.tunnel !== undefined && !isId(egress.tunnel))) return 'egress';
  for (const [field, obj, types] of [
    ['subject', subject, { kind: 'string', application: 'string', identifier: 'string' }],
    ['match', match, {
      source: 'string',
      destination: 'string',
      protocol: 'string',
      ports: 'object',
      interfaceMark: 'number'
    }],
    ['match', match.ports, { from: 'number', to: 'number' }],
    ['egress', egress, {
      kind: 'string', tunnel: 'string', side: 'string', devId: 'string', key: 'string'
    }]
  ]) {
    for (const [key, value] of Object.entries(obj)) {
      const type = typeof value;
      if (type !== types[key]) return field;
    }
  }
}

function sign (data) {
  const secret = require('../configs')().get('appDiversionCursorSecret');
  return createHmac('sha256', secret).update(data).digest('base64url');
}

function encode (scope, last) {
  const data = Buffer.from(JSON.stringify({ scope, last, expires: Date.now() + 900000 }))
    .toString('base64url');
  return data + '.' + sign(data);
}

function decode (cursor, scope) {
  if (cursor.length > 2048 || !/^[\w-]+\.[\w-]{43}$/.test(cursor)) return;
  const [data, signature] = cursor.split('.');
  if (!timingSafeEqual(Buffer.from(signature), Buffer.from(sign(data)))) return;
  try {
    const page = JSON.parse(Buffer.from(data, 'base64url').toString());
    if (page.scope === scope && page.expires > Date.now() && isId(page.last)) return page.last;
  } catch (err) {
    return undefined;
  }
}

class AppDiversionsService {
  constructor ({
    model = Policy, devices = require('../models/devices').devices,
    tunnels = require('../models/tunnels'),
    generationModel = require('../models/appDiversionGenerations')
  } = {}) {
    this.generations = generationModel;
    this.model = model;
    this.devices = devices;
    this.tunnels = tunnels;
  }

  async run (operation, req) {
    const org = req.query.org.toLowerCase();
    const { id, deviceId } = req.params;
    try {
      if (operation === 'list') return await this.list(org, req.query, String(req.user._id));
      if (operation === 'status') return await this.status(org, deviceId);
      if (operation === 'detail') {
        if (!isId(id)) return bad('id');
        const row = await this.model.findOne({ _id: id, org });
        return row ? success(row) : missing();
      }
      const session = await require('../mongoConns.js')().getMainDB().startSession();
      try {
        let result;
        await session.withTransaction(async () => {
          result = await this.mutate(operation, org, req, session);
        });
        return result;
      } finally {
        await session.endSession();
      }
    } catch (err) {
      if (err.code === 11000) return error(409, 'NAME_CONFLICT', 'name');
      if (err.name === 'ValidationError') return bad(Object.keys(err.errors)[0].split('.')[0]);
      if (['StrictModeError', 'CastError'].includes(err.name)) return bad(err.path);
      return error(503, 'SERVICE_UNAVAILABLE');
    }
  }

  async mutate (operation, org, req, session) {
    const { id } = req.params;
    if (operation === 'create') return await this.write(org, req.body, null, session);
    if (!isId(id)) return bad('id');
    const filter = { _id: id, org };
    const row = await this.model.findOne(filter, null, { session });
    if (!row) return missing();
    if (operation === 'replace') return await this.write(org, req.body, row, session);
    const revision = Number(req.query.revision);
    if (!/^[1-9]\d*$/.test(req.query.revision) || !Number.isSafeInteger(revision)) {
      return bad('revision');
    }
    if (revision !== row.revision) return conflict();
    const deleted = await this.model.findOneAndDelete({ ...filter, revision }, { session });
    if (deleted?.enabled === true) await this.bump(org, row.device, session);
    return deleted ? { code: 204, payload: '' } : conflict();
  }

  async bump (org, device, session) {
    const record = await this.generations.findOneAndUpdate({ org, device }, {
      $inc: { generation: 1 },
      $set: { state: 'pending', errorCode: null, observed: null, rolledBack: null }
    }, { upsert: true, new: true, session });
    if (!Number.isSafeInteger(record?.generation) || record.generation < 1) {
      throw new Error('Invalid app diversion generation');
    }
  }

  async write (org, body, row, session) {
    const field = invalidField(body, Boolean(row), org);
    if (field !== undefined) return bad(field);
    const policy = new Policy({ ...body, org });
    await policy.validate();
    const { device, subject, egress, revision, name, enabled, match } = policy;
    if (row) {
      if (device !== String(row.device)) return bad('device');
      if (subject.application !== String(row.subject.application) ||
          subject.identifier !== row.subject.identifier || subject.kind !== row.subject.kind) {
        return bad('subject');
      }
      if (revision !== row.revision) return conflict();
      if (!Number.isSafeInteger(revision + 1)) return bad('revision');
    }
    const inventory = await this.devices.findOne({ _id: device, org }, {
      'applications.app': 1,
      'applications.identifier': 1,
      'applications.status': 1,
      'applications.pendingToUpgrade': 1,
      'interfaces.devId': 1,
      'interfaces._id': 1
    }).lean();
    if (!inventory) return missing();
    if (!inventory.applications?.some(a => String(a.app) === subject.application &&
        a.identifier === subject.identifier && a.status === 'installed' && !a.pendingToUpgrade)) {
      return bad('subject');
    }
    const unavailable = error(409, 'TARGET_UNAVAILABLE', 'egress');
    if (egress.kind === 'interface' && !inventory.interfaces?.some(i =>
      i.devId === egress.devId && i.devId.replace(/\./g, ':') === egress.key)) return unavailable;
    if (egress.kind === 'tunnel') {
      const tunnel = await this.tunnels.findOne({ _id: egress.tunnel, org }, {
        deviceA: 1, deviceB: 1, interfaceA: 1, interfaceB: 1
      });
      if (!tunnel || String(tunnel['device' + egress.side]) !== device) return unavailable;
      const endpoint = tunnel['interface' + egress.side];
      if (!endpoint || !inventory.interfaces?.some(i => String(i._id) === String(endpoint))) {
        return unavailable;
      }
    }
    if (!row) {
      const [created] = await this.model.create([policy], { session });
      if (enabled === true) await this.bump(org, device, session);
      return success(created, 201);
    }
    const effective = row.enabled === true || enabled === true;
    const updated = await this.model.findOneAndUpdate(
      { _id: row._id, org, revision },
      { $set: { name, enabled, match, egress }, $inc: { revision: 1 } },
      { new: true, runValidators: true, session }
    );
    if (updated && effective) await this.bump(org, device, session);
    return updated ? success(updated) : conflict();
  }

  async list (org, query, user) {
    const filter = { org };
    if (query.device !== undefined) {
      if (!isId(query.device)) return bad('device');
      filter.device = query.device.toLowerCase();
    }
    if (query.limit !== undefined && !/^([1-9]\d?|100)$/.test(query.limit)) return bad('limit');
    const limit = Number(query.limit ?? 50);
    const scope = JSON.stringify([user, org, filter.device, limit]);
    if (query.cursor !== undefined) {
      const last = decode(query.cursor, scope);
      if (!last) return bad('cursor');
      filter._id = { $gt: last };
    }
    const items = await this.model.find(filter, '_id device name enabled revision')
      .sort({ _id: 1 }).limit(limit + 1);
    let nextCursor = null;
    if (items.length > limit) {
      items.pop();
      nextCursor = encode(scope, String(items[limit - 1]._id));
    }
    return success({ items, nextCursor });
  }

  async status (org, id) {
    if (!isId(id)) return bad('deviceId');
    const device = id.toLowerCase();
    if (!await this.devices.findOne({ _id: device, org }, { _id: 1 })) return missing();
    const rows = await this.model.find({ org, device, enabled: true }, '_id revision')
      .sort({ _id: 1 });
    const saved = rows.map(row => ({ id: String(row._id), revision: row.revision }));
    const record = await this.generations.findOne({ org, device });
    const generation = record?.generation ?? 0;
    const observed = record?.observed;
    return success({
      device,
      generation,
      saved,
      observed: observed && observed.generation === generation
        ? {
            generation,
            policies: (observed.policies || [])
              .map(p => ({ id: String(p.id), revision: p.revision })),
            checkedAt: observed.checkedAt
          }
        : null,
      state: record?.state ?? (saved.length ? 'pending' : 'applied'),
      errorCode: record?.errorCode ?? null
    });
  }
}

module.exports = AppDiversionsService;
