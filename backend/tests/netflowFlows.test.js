/** @jest-environment node */
const express = require('express');
const { Types: { ObjectId } } = require('mongoose');

jest.mock('../mongoConns.js', () => {
  const main = require('mongoose').createConnection();
  return () => ({ getMainDB: () => main });
});
jest.mock('../configs', () => () => ({
  get: key => key === 'restUiUrl' ? ['https://localhost'] : false
}));
jest.mock('../models/accesstokens', () => ({ updateMany: jest.fn() }));
jest.mock('../logging/logging', () => () => ({ error: jest.fn() }));
jest.mock('../utils/deviceQueue', () => { throw new Error('Unexpected device queue import'); });

const router = require('../routes/netflow');
const Service = require('../services/NetflowService');
const fs = require('fs');
const { EventEmitter } = require('events');
const Flows = require('../models/netflowFlows');
const { loadBindings } = require('../netflow/bindings');
const { decodePacket, createTemplateStore } = require('../netflow/decoder');
const { NetflowCollector } = require('../netflow/collector');

const id = () => new ObjectId().toString();
const orgId = id();
const deviceId = id();
const binding = {
  orgId, deviceId, sourceIp: '192.0.2.1', collectorIp: '192.0.2.2', collectorPort: 2055
};
const now = new Date('2026-01-01T01:00:00.000Z');

function manifest (entries = [binding]) {
  const read = jest.spyOn(fs, 'readFileSync').mockReturnValueOnce(JSON.stringify(entries));
  try {
    return loadBindings('bindings.json');
  } finally {
    read.mockRestore();
  }
}

test('canonical addresses, counters and numeric bounds', () => {
  expect(Flows.isCanonicalIpv4('001.2.3.4')).toBe(false);
  expect(Flows.isCanonicalIpv4('1.2.3.4')).toBe(true);
  for (const value of ['0', '18446744073709551615']) expect(Flows.isUnsigned64(value)).toBe(true);
  for (const value of ['01', '18446744073709551616', '+1', ' 1', 1]) {
    expect(Flows.isUnsigned64(value)).toBe(false);
  }
  const row = new Flows({ srcPort: -1, dstPort: 65536, protocol: 1.2, bytes: 1 });
  expect(Object.keys(row.validateSync().errors)).toEqual(
    expect.arrayContaining(['srcPort', 'dstPort', 'protocol', 'bytes'])
  );
  expect(Flows.schema.indexes()).toEqual(expect.arrayContaining([
    [{ expiresAt: 1 }, expect.objectContaining({ expireAfterSeconds: 0 })],
    [{ org: 1, device: 1, receivedAt: -1, _id: -1 }, expect.any(Object)]
  ]));
});

test('binding lookups and missing file', () => {
  const bindings = manifest();
  expect(bindings.byDevice(orgId.toUpperCase(), deviceId)).toEqual(binding);
  expect(bindings.bySenderKey('192.0.2.2', 2055, '192.0.2.1')).toEqual(binding);
  expect(() => loadBindings()).toThrow();
  expect(() => loadBindings('missing-netflow-file.json')).toThrow();
});

test.each([
  [binding], [[binding, { ...binding, orgId: id(), sourceIp: '192.0.2.3' }]],
  [[binding, { ...binding, deviceId: id(), collectorPort: 2056 }]],
  [[binding, { ...binding, deviceId: id() }]], [[{ ...binding, collectorPort: '1' }]],
  [[{ ...binding, collectorPort: 0 }]], [[{ ...binding, extra: 1 }]],
  [[{ ...binding, sourceIp: '224.0.0.1' }]], [[{ ...binding, deviceId: null }]]
])('rejects invalid manifest %#', entries => {
  expect(() => manifest(entries)).toThrow(expect.objectContaining({ code: 'BAD_REQUEST' }));
});

function words (...values) {
  const buf = Buffer.alloc(values.length * 2);
  values.forEach((value, i) => buf.writeUInt16BE(value, i * 2));
  return buf;
}

function v5 () {
  const rec = Buffer.alloc(48);
  rec.set([1, 2, 3, 4, 5, 6, 7, 8]);
  rec.writeUInt32BE(9, 16);
  rec.writeUInt32BE(100, 20);
  rec.set(words(50000, 443), 32);
  rec[38] = 6;
  return Buffer.concat([words(5, 2), Buffer.alloc(20), rec, rec]);
}

const common = { srcIp: '1.2.3.4', dstIp: '5.6.7.8', srcPort: 50000, dstPort: 443, protocol: 6 };
const decode = (buffer, options) => decodePacket({
  buffer, version: buffer.length >= 2 ? buffer.readUInt16BE() : 5, bindingKey: 'a', ...options
});

test('v5 retains complete records and reports a truncated record', () => {
  const flow = { ...common, version: 5, bytes: '100', packets: '9' };
  expect(decode(v5())).toEqual({ flows: [flow, flow], drops: [] });
  expect(decode(v5().subarray(0, -1))).toEqual({ flows: [flow], drops: ['SHORT'] });
  expect(decode(Buffer.alloc(1)).drops).toEqual(['SHORT']);
  expect(decode(v5(), { version: 9 }).drops).toEqual(['BAD_VERSION']);
});

const set = (id, body) => Buffer.concat([words(id, body.length + 4), body]);
function packet (version, ...sets) {
  const header = Buffer.alloc(version === 9 ? 20 : 16);
  const buf = Buffer.concat([header, ...sets]);
  buf.set(words(version, version === 9 ? sets.length : buf.length));
  return buf;
}
const fields = [8, 4, 12, 4, 7, 2, 11, 2, 4, 1, 1, 8, 2, 8];
const record = Buffer.concat([
  Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]), words(50000, 443), Buffer.from([6]),
  words(65535, 65535, 65535, 65535, 0, 1, 0, 2)
]);
const data = set(256, record);

test.each([9, 10])('version %i learns, isolates, refreshes and expires templates', version => {
  const template = set(version === 9 ? 0 : 2, words(256, 7, ...fields));
  const templates = createTemplateStore();
  const read = (now, ...sets) => decode(packet(version, ...sets), { templates, now });
  expect(read(0, data).drops).toEqual(['UNKNOWN_TEMPLATE']);
  expect(read(0, template, data).flows).toEqual([
    { ...common, version, bytes: '18446744073709551615', packets: '4294967298' }
  ]);
  expect(decode(packet(version, data), { templates, bindingKey: 'b' }).flows).toEqual([]);
  read(590000, template);
  expect(read(600000, data).flows).toHaveLength(1);
  expect(read(1190000, data).drops).toEqual(['TEMPLATE_EXPIRED']);
  expect(read(0, words(256, 0)).drops).toEqual(['MALFORMED_SET']);
  expect(read(0, template.subarray(0, -1)).drops).toEqual(['MALFORMED_SET']);
});

test('IPFIX enterprise number, variable lengths and malformed templates', () => {
  const template = set(2, words(256, 7, 32776, 4, 0, 42, ...fields.slice(2)));
  expect(decode(packet(10, template, data)).flows).toHaveLength(1);
  const variable = set(2, words(256, 8, ...fields, 99, 65535));
  for (const prefix of [[1], [255, 0, 1]]) {
    const body = Buffer.concat([record, Buffer.from([...prefix, 7])]);
    expect(decode(packet(10, variable, set(256, body))).drops).toEqual(['UNSUPPORTED_FIELD']);
  }
  expect(decode(packet(10, set(2, words(256, 1)))).drops).toEqual(['MALFORMED_TEMPLATE']);
});

test.each([9, 10])('version %i options, padding and truncated templates', version => {
  const ipfix = version === 10;
  const options = set(ipfix ? 3 : 1, words(256, ipfix ? 2 : 4, ipfix ? 1 : 4, 1, 4, 2, 4));
  expect(decode(packet(version, options, set(256, Buffer.alloc(8, 1)))))
    .toEqual({ flows: [], drops: [] });
  const template = set(ipfix ? 2 : 0, words(256, 7, ...fields));
  expect(decode(packet(version, template, set(256, Buffer.alloc(record.length)))))
    .toEqual({ flows: [], drops: [] });
  for (let n = 1; n < template.length - 4; n++) {
    const partial = set(ipfix ? 2 : 0, template.subarray(4, 4 + n));
    expect(decode(packet(version, partial)).drops).toEqual(['MALFORMED_TEMPLATE']);
  }
});

test('template store bounds and reset', () => {
  const store = createTemplateStore({ maxTemplates: 1 });
  store.learn(['a'], 1);
  store.learn(['b'], 2);
  expect(store.get(['a'])).toBeUndefined();
  store.reset('b');
  expect(store.get(['b'])).toBeUndefined();
});

test('collector stores only accepted batches and redacts storage errors', async () => {
  const store = { insertMany: jest.fn() };
  const resolveAccepted = jest.fn().mockReturnValue({ version: 5 });
  const logger = { error: jest.fn() };
  const collector = new NetflowCollector({
    bindings: manifest(), resolveAccepted, store, retentionDays: 7, now: () => now, logger
  });
  const input = { ...binding, buffer: v5() };
  expect((await collector.handlePacket(input)).stored).toBe(2);
  expect(store.insertMany.mock.calls[0][0][0]).toMatchObject({
    ...common, org: orgId, device: deviceId, receivedAt: now, expiresAt: new Date(+now + 604800000)
  });
  resolveAccepted.mockReturnValueOnce(false);
  expect((await collector.handlePacket(input)).drops).toEqual(['BINDING_NOT_ACCEPTED']);
  const unknown = await collector.handlePacket({ ...input, sourceIp: '192.0.2.99' });
  expect(unknown.drops).toEqual(['UNKNOWN_SENDER']);
  expect(store.insertMany).toHaveBeenCalledTimes(1);
  store.insertMany.mockRejectedValueOnce(new Error('secret'));
  expect((await collector.handlePacket(input)).stored).toBe(0);
  expect(logger.error).toHaveBeenCalledWith('NetFlow batch failed');
});

test('collector requires a fresh template after exporter reset or revoked acceptance', async () => {
  const store = { insertMany: jest.fn() };
  const resolveAccepted = jest.fn().mockReturnValue({ version: 9 });
  const collector = new NetflowCollector({
    bindings: manifest(), resolveAccepted, store, retentionDays: 1, now: () => now
  });
  const send = (...sets) => collector.handlePacket({ ...binding, buffer: packet(9, ...sets) });
  const template = set(0, words(256, 7, ...fields));
  await send(template);
  expect((await send(data)).stored).toBe(1);
  collector.reset(binding);
  expect((await send(data)).drops).toEqual(['UNKNOWN_TEMPLATE']);
  await send(template);
  resolveAccepted.mockReturnValueOnce(false);
  expect((await send(data)).drops).toEqual(['BINDING_NOT_ACCEPTED']);
  expect((await send(data)).drops).toEqual(['UNKNOWN_TEMPLATE']);
  expect(store.insertMany).toHaveBeenCalledTimes(1);
});

test.each([0, 31, 1.5])('rejects retention %s before binding', async retentionDays => {
  await expect(new NetflowCollector({ retentionDays }).start()).rejects.toThrow(RangeError);
});

test('one socket per destination, explicit start and idempotent stop', async () => {
  const socket = new EventEmitter();
  socket.bind = jest.fn((port, ip, ready) => ready());
  socket.close = jest.fn();
  const dgram = { createSocket: jest.fn(() => socket) };
  const bindings = manifest([binding, { ...binding, deviceId: id(), sourceIp: '192.0.2.4' }]);
  const collector = new NetflowCollector({ bindings, retentionDays: 1, dgram });
  expect(dgram.createSocket).not.toHaveBeenCalled();
  await Promise.all([collector.start(), collector.start()]);
  expect(socket.bind).toHaveBeenCalledTimes(1);
  await collector.stop();
  await collector.stop();
  expect(socket.close).toHaveBeenCalledTimes(1);
});

describe('GET flows', () => {
  const from = '2026-01-01T00:00:00.000Z';
  const to = now.toISOString();
  const path = '/devices/' + deviceId + '/flows';
  const range = '?from=' + from + '&to=' + to;
  let app, user, mask, enabled, model;
  beforeEach(() => {
    user = { _id: id(), defaultAccount: { _id: id() }, defaultOrg: { _id: orgId } };
    mask = 1;
    enabled = true;
    model = {
      find: jest.fn().mockReturnThis(),
      sort: jest.fn().mockReturnThis(),
      limit: jest.fn().mockReturnThis(),
      lean: jest.fn().mockResolvedValue([])
    };
    const devices = { findOne: async q => q.org === orgId && q._id === deviceId };
    app = express();
    app.use(express.json());
    app.use((req, res, next) => {
      req.user = user;
      next();
    });
    app.use(router({
      service: new Service({
        devices, flowsModel: model, now: () => now, model: { create: x => x }
      }),
      organizations: { findById: async () => ({ account: user.defaultAccount._id }) },
      getUserPermissions: async () => ({ netflow: mask }),
      isEnabled: () => enabled
    }));
  });

  // Dispatch through Express without listening on a network interface.
  function request (url, method = 'GET', body) {
    const { IncomingMessage, ServerResponse } = require('http');
    const req = new IncomingMessage(new (require('net').Socket)());
    req.method = method;
    req.url = url;
    if (body) {
      const data = Buffer.from(JSON.stringify(body));
      req.headers = { 'content-type': 'application/json', 'content-length': String(data.length) };
      req.push(data);
    }
    req.push(null);
    const res = new ServerResponse(req);
    return new Promise((resolve, reject) => {
      res.end = data => resolve({ status: res.statusCode, json: () => JSON.parse(data) });
      app(req, res, reject);
    });
  }

  const get = (query = range) => request(path + query);

  test('gate, permission bits, scoped lookup and JWT', async () => {
    enabled = false;
    expect((await get()).status).toBe(404);
    enabled = true;
    mask = 4;
    expect((await get()).status).toBe(403);
    const put = await request(path.replace('flows', 'settings'), 'PUT', {
      enabled: false, version: 5, collectorIp: '192.0.2.1', collectorPort: 2055, revision: 0
    });
    expect(put.status).toBe(200);
    mask = 0;
    expect((await get()).status).toBe(403);
    mask = 1;
    user.defaultOrg._id = id();
    expect((await get()).status).toBe(404);
    user = null;
    expect((await get()).status).toBe(401);
    expect(model.find).not.toHaveBeenCalled();
  });

  test('rejects GET bodies', async () => {
    const { status } = await request(path + range, 'GET', {});
    expect(status).toBe(400);
  });

  test.each([
    ['', 'from'], ['?from=' + from, 'to'], [range.replace('01-01', '02-31'), 'from'],
    [range.replace(to, from), 'to'], [range.replace(to, '2026-01-02T00:00:00.001Z'), 'to'],
    [range + '&from=x', 'from'], [range + '&org=x', 'org'], [range + '&limit=501', 'limit'],
    [range + '&limit=01', 'limit'], [range + '&cursor=!', 'cursor'],
    [range + '&cursor=YWJj', 'cursor'],
    ...[{ id: id() }, { receivedAt: from, id: 'x' }, { receivedAt: from, id: id(), x: 1 }]
      .map(x => [
        range + '&cursor=' + Buffer.from(JSON.stringify(x)).toString('base64url'), 'cursor'
      ])
  ])('invalid query %#', async (query, field) => {
    const response = await get(query);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ code: 'BAD_REQUEST', field });
    expect(model.find).not.toHaveBeenCalled();
  });

  test('viewer pages below the last returned pair with expiry and scope intact', async () => {
    const receivedAt = new Date(from);
    const row = {
      ...common, receivedAt, _id: new ObjectId(), org: orgId, version: 9, bytes: '1', packets: '2'
    };
    model.lean.mockResolvedValueOnce([row, { ...row, _id: new ObjectId() }]);
    const response = await get(range + '&limit=1');
    expect(response.status).toBe(200);
    const { items, nextCursor } = await response.json();
    expect(items).toEqual([{
      ...common, receivedAt: from, id: String(row._id), version: 9, bytes: '1', packets: '2'
    }]);
    const query = {
      org: orgId,
      device: deviceId,
      receivedAt: { $gte: receivedAt, $lt: now },
      expiresAt: { $gt: now }
    };
    expect(model.find).toHaveBeenCalledWith(query);
    expect(model.sort).toHaveBeenCalledWith({ receivedAt: -1, _id: -1 });
    expect(model.limit).toHaveBeenCalledWith(2);
    const next = await get(range + '&cursor=' + nextCursor);
    expect(await next.json()).toEqual({ items: [], nextCursor: null });
    expect(model.limit).toHaveBeenLastCalledWith(101);
    expect(model.find).toHaveBeenLastCalledWith({
      ...query, $or: [{ receivedAt: { $lt: receivedAt } }, { receivedAt, _id: { $lt: row._id } }]
    });
  });

  test('storage failure', async () => {
    model.lean.mockRejectedValueOnce(new Error());
    const response = await get();
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ code: 'SERVICE_UNAVAILABLE', field: null });
  });
});
