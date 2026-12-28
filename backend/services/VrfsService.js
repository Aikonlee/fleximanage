'use strict';

const { createHmac, timingSafeEqual } = require('crypto');
const Policy = require('../models/vrfs');
const Service = require('./Service');

const isId = v => typeof v === 'string' && /^[a-f\d]{24}$/i.test(v);
const isObject = v => v && typeof v === 'object' && !Array.isArray(v);
const error = (code, name, field = null) => ({ code, payload: { code: name, field } });
const bad = field => error(400, 'BAD_REQUEST', field);
const missing = () => error(404, 'NOT_FOUND');
const conflict = () => error(409, 'REVISION_CONFLICT', 'revision');
const success = (payload, code = 200) => Service.successResponse(payload, code);

const arrays = ['interfaces', 'subInterfaces', 'routes', 'exports', 'tunnels', 'policies'];
const mutable = ['name', 'description', ...arrays];

function invalidField (body, replacing) {
  if (!isObject(body)) return null;
  const fields = [...mutable, 'device', 'vrfId'];
  if (replacing) fields.push('revision');
  for (const key of Object.keys(body)) if (!fields.includes(key)) return key;
  if (replacing && (!Number.isSafeInteger(body.revision) || body.revision < 1)) return 'revision';
  if (!isId(body.device)) return 'device';
  if (typeof body.name !== 'string') return 'name';
  if (body.description !== undefined && typeof body.description !== 'string') return 'description';
  if (typeof body.vrfId !== 'number' || !Number.isInteger(body.vrfId)) return 'vrfId';
  for (const field of arrays) {
    if (body[field] !== undefined && !Array.isArray(body[field])) return field;
  }
  for (const field of ['interfaces', 'subInterfaces']) {
    if (body[field]?.some(key => typeof key !== 'string')) return field;
  }
  for (const r of body.routes || []) {
    if (!isObject(r) || Object.keys(r).length !== 4 || typeof r.destination !== 'string' ||
        typeof r.gateway !== 'string' || typeof r.interface !== 'string' ||
        !Number.isInteger(r.metric)) return 'routes';
  }
  for (const e of body.exports || []) {
    if (!isObject(e) || Object.keys(e).length !== 2 || !isId(e.to) ||
        typeof e.prefix !== 'string') return 'exports';
  }
}

function range (prefix) {
  const [ip, bits] = prefix.split('/');
  const start = ip.split('.').reduce((n, octet) => n * 256 + Number(octet), 0);
  return [start, start + 2 ** (32 - Number(bits))];
}

function validateExports (rows) {
  const graph = new Map(rows.map(row => [String(row._id), row.exports]));
  const invalid = bad('exports');
  for (const [source, edges] of graph) {
    const targets = new Map();
    for (const edge of edges) {
      const target = String(edge.to);
      if (source === target) return invalid;
      if (!graph.has(target)) return missing();
      const ranges = targets.get(target) || [];
      const [start, end] = range(edge.prefix);
      if (ranges.some(([a, b]) => start < b && a < end)) return invalid;
      ranges.push([start, end]);
      targets.set(target, ranges);
    }
  }

  // A cycle is forbidden even if successive edges carry different prefixes.
  const active = new Set();
  const done = new Set();
  function cyclic (source) {
    if (done.has(source)) return false;
    if (active.has(source)) return true;
    active.add(source);
    if (graph.get(source).some(e => cyclic(String(e.to)))) return true;
    active.delete(source);
    done.add(source);
    return false;
  }
  for (const source of graph.keys()) {
    if (cyclic(source)) return invalid;
    const seen = new Set();
    const stack = [...graph.get(source)];
    while (stack.length) {
      const { to, prefix } = stack.pop();
      const key = to + '/' + prefix;
      if (seen.has(key)) return invalid;
      seen.add(key);
      for (const edge of graph.get(String(to))) {
        if (edge.prefix === prefix) stack.push(edge);
      }
    }
  }
}

function validateBindings (policy, inventory, others) {
  const isLanPort = port => port?.type === 'LAN' || port?.type === 'TRUNK';
  const ports = new Map();
  for (const port of inventory.interfaces || []) {
    const key = Policy.normalizeKey(port.devId);
    ports.set(key, ports.has(key) ? null : port);
  }
  const occupied = new Set(others.flatMap(row => [...row.interfaces, ...row.subInterfaces]));
  for (const field of ['interfaces', 'subInterfaces']) {
    for (const key of policy[field]) {
      const port = ports.get(key);
      if (port?.isAssigned !== true) return bad(field);
      if (field === 'interfaces') {
        if (port.parentDevId || !isLanPort(port)) return bad(field);
      } else if (!port.parentDevId || !port.vlanTag ||
          !isLanPort(ports.get(Policy.normalizeKey(port.parentDevId)))) return bad(field);
      if (occupied.has(key)) return error(409, 'BINDING_CONFLICT', field);
    }
  }
}

function sign (data) {
  const secret = require('../configs')().get('vrfCursorSecret');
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

class VrfsService {
  constructor ({
    model = Policy, devices = require('../models/devices').devices,
    generationModel = require('../models/vrfGenerations')
  } = {}) {
    this.generations = generationModel;
    this.model = model;
    this.devices = devices;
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
      if (err.code === 11000 && err.keyPattern?.vrfId) {
        return error(409, 'VRF_ID_CONFLICT', 'vrfId');
      }
      if (err.code === 11000 && (!err.keyPattern || err.keyPattern.name)) {
        return error(409, 'NAME_CONFLICT', 'name');
      }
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
    const used = arrays.find(field => row[field].length);
    if (used) return error(409, 'IN_USE', used);
    const inbound = await this.model.findOne(
      { org, device: row.device, 'exports.to': row._id }, null, { session });
    if (inbound) return error(409, 'IN_USE', 'exports');
    // Proof of table removal arrives with dispatch.
    const deleted = await this.model.findOneAndDelete({ ...filter, revision }, { session });
    if (deleted) await this.bump(org, row.device, session);
    return deleted ? { code: 204, payload: '' } : conflict();
  }

  async bump (org, device, session) {
    const record = await this.generations.findOneAndUpdate({ org, device }, {
      $inc: { generation: 1 },
      $set: { state: 'pending', errorCode: null, observed: null, rolledBack: null }
    }, { upsert: true, new: true, session });
    // MongoDB $inc bypasses Mongoose update validators.
    if (!Number.isSafeInteger(record?.generation) || record.generation < 1) {
      throw new Error('Invalid VRF generation');
    }
  }

  async write (org, body, row, session) {
    const field = invalidField(body, Boolean(row));
    if (field !== undefined) return bad(field);
    const policy = new Policy({ ...body, org, ...(row && { _id: row._id }) });
    await policy.validate();
    const { device, revision } = policy;
    if (row) {
      if (device !== String(row.device)) return bad('device');
      // Provisional freeze until first dispatch can be tracked.
      if (policy.vrfId !== row.vrfId) return bad('vrfId');
      if (revision !== row.revision) return conflict();
      if (!Number.isSafeInteger(revision + 1)) return bad('revision');
    }
    const inventory = await this.devices.findOne({ _id: device, org }, {
      'interfaces.devId': 1,
      'interfaces.parentDevId': 1,
      'interfaces.vlanTag': 1,
      'interfaces.type': 1,
      'interfaces.isAssigned': 1
    }, { session }).lean();
    if (!inventory) return missing();
    const filter = { org, device };
    if (row) filter._id = { $ne: row._id };
    const others = await this.model.find(filter, 'interfaces subInterfaces exports', { session })
      .lean();
    const violation = validateBindings(policy, inventory, others) ||
      validateExports([...others, policy]);
    if (violation) return violation;
    if (!row) {
      const [created] = await this.model.create([policy], { session });
      await this.bump(org, device, session);
      return success(created, 201);
    }
    const values = policy.toObject();
    const updated = await this.model.findOneAndUpdate(
      { _id: row._id, org, revision },
      { $set: Object.fromEntries(mutable.map(k => [k, values[k]])), $inc: { revision: 1 } },
      { new: true, runValidators: true, session }
    );
    if (updated) await this.bump(org, device, session);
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
    const items = await this.model.find(filter, '_id device name vrfId revision')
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
    const rows = await this.model.find({ org, device }, 'vrfId revision')
      .sort({ _id: 1 });
    const saved = rows.map(row => ({ vrfId: row.vrfId, revision: row.revision }));
    const record = await this.generations.findOne({ org, device });
    const generation = record?.generation ?? 0;
    const observed = record?.observed;
    return success({
      device,
      generation,
      saved,
      observed: observed?.generation === generation
        ? { generation, tables: observed.tables, checkedAt: observed.checkedAt }
        : null,
      state: record?.state ?? (saved.length ? 'pending' : 'applied'),
      errorCode: record?.errorCode ?? null
    });
  }
}

module.exports = VrfsService;
module.exports.validateExports = validateExports;
