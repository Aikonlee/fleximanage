/** @jest-environment node */
const express = require('express');
const http = require('http');
const { Types: { ObjectId } } = require('mongoose');

jest.mock('../mongoConns.js', () => {
  const analytics = require('mongoose').createConnection();
  return () => ({ getAnalyticsDB: () => analytics });
});
jest.mock('../configs', () => () => ({
  get: key => key === 'restUiUrl' ? ['https://localhost'] : false
}));
jest.mock('../logging/logging', () => () => ({ error: jest.fn() }));

const Rollups = require('../models/analytics/networkAnalyticsRollup');
const NetworkAnalyticsService = require('../services/NetworkAnalyticsService');
const networkAnalyticsRouter = require('../routes/networkAnalytics');

const id = () => new ObjectId().toString();
const org = id();
const device = id();
const caller = id();
const now = 1800000600;
const secret = 'cursor-test-secret';
const validQuery = {
  org,
  scope: 'org',
  metric: 'rx_bps',
  from: '1800000000',
  to: '1800000600',
  interval: '300'
};
const makeRow = (start, overrides = {}) => ({
  org,
  scope: 'org',
  device: null,
  subject: '',
  metric: 'rx_bps',
  interval: 300,
  start,
  sum: 10,
  count: 2,
  min: 2,
  max: 8,
  expiresAt: new Date((now + 3600) * 1000),
  ...overrides
});

function createService ({ rows = [], nowSeconds = now, orgList = [org], deviceFound = true } = {}) {
  const model = {
    RETENTION_SECONDS: Rollups.RETENTION_SECONDS,
    METRICS_BY_SCOPE: Rollups.METRICS_BY_SCOPE,
    limits: [],
    find: jest.fn(() => {
      const chain = {
        sort: jest.fn(() => chain),
        limit: jest.fn(value => {
          model.limits.push(value);
          return chain;
        }),
        lean: jest.fn().mockResolvedValue(rows)
      };
      return chain;
    })
  };
  const devicesModel = {
    findOne: jest.fn().mockResolvedValue(deviceFound ? { _id: device } : null)
  };
  const getAccessTokenOrgList = jest.fn().mockResolvedValue(orgList);
  const service = new NetworkAnalyticsService({
    model,
    devicesModel,
    getAccessTokenOrgList,
    now: () => nowSeconds,
    config: {
      networkAnalyticsEnabled: true,
      networkAnalyticsCursorSecret: secret
    }
  });
  return { service, model, devicesModel, getAccessTokenOrgList };
}

function requestFor (query = validQuery, user = { _id: caller }) {
  return { query: { ...query }, user };
}

describe('network analytics rollup schema', () => {
  const base = {
    org,
    scope: 'org',
    device: null,
    subject: '',
    metric: 'rx_bps',
    interval: 300,
    start: 1800000000,
    sum: 10,
    count: 2,
    min: 2,
    max: 8,
    updatedAt: new Date(now * 1000),
    expiresAt: Rollups.expiresAtFor(300, 1800000000)
  };

  test('uses the required indexes and analytics collection', () => {
    expect(Rollups.collection.name).toBe('networkAnalyticsRollups');
    expect(Rollups.schema.indexes()).toEqual([
      [{ org: 1, scope: 1, device: 1, subject: 1, metric: 1, interval: 1, start: 1 },
        expect.objectContaining({ unique: true })],
      [{ org: 1, interval: 1, start: 1 }, expect.any(Object)],
      [{ expiresAt: 1 }, expect.objectContaining({ expireAfterSeconds: 0 })]
    ]);
  });

  test('calculates retention from bucket end for both intervals', () => {
    expect(Rollups.expiresAtFor(300, 1800000000))
      .toEqual(new Date((1800000000 + 300 + 8 * 86400) * 1000));
    expect(Rollups.expiresAtFor(3600, 1800000000))
      .toEqual(new Date((1800000000 + 3600 + 35 * 86400) * 1000));
    expect(() => Rollups.expiresAtFor(600, 0)).toThrow(RangeError);
  });

  test.each([300, 3600])('accepts bucket-end expiry for interval %s', interval => {
    const start = 1800000000;
    expect(new Rollups({
      ...base,
      interval,
      expiresAt: Rollups.expiresAtFor(interval, start)
    }).validateSync()).toBeUndefined();
  });

  test.each([
    ['write-time expiry', { expiresAt: new Date(now * 1000) }],
    ['one-second drift', { expiresAt: new Date(base.expiresAt.getTime() + 1000) }],
    ['non-Date expiry', { expiresAt: 'not-a-date' }],
    ['undefined expiry', { expiresAt: undefined }],
    ['invalid interval/start', { interval: 600, start: -1 }]
  ])('rejects invalid expiresAt: %s', (description, overrides) => {
    expect(new Rollups({ ...base, ...overrides }).validateSync()).toBeDefined();
  });

  test.each([
    [{ scope: 'health', metric: 'rx_bps' }],
    [{ scope: 'org', device: new ObjectId() }],
    [{ scope: 'device', device: null }],
    [{ scope: 'device', subject: 'unexpected' }],
    [{ scope: 'interface', device: new ObjectId(), subject: '' }],
    [{ scope: 'interface', device: new ObjectId(), subject: 'bad\u0001key' }],
    [{ scope: 'application', device: new ObjectId(), subject: 'app', metric: 'cpu' }],
    [{ start: -1 }],
    [{ sum: Infinity }],
    [{ min: -Infinity }],
    [{ max: NaN }],
    [{ count: 0 }],
    [{ count: 1.5 }]
  ])('rejects invalid rollup values %#', overrides => {
    const data = { ...base, ...overrides };
    if (['device', 'interface', 'application'].includes(data.scope) && !data.device) {
      delete data.device;
    }
    expect(new Rollups(data).validateSync()).toBeDefined();
  });

  test('allows org null-device rows and valid non-org identities', () => {
    expect(new Rollups(base).validateSync()).toBeUndefined();
    expect(new Rollups({
      ...base, scope: 'interface', device: new ObjectId(), subject: 'eth0:0'
    }).validateSync()).toBeUndefined();
  });
});

describe('network analytics service read contract', () => {
  test('gate, authentication, and parameter shape fail closed', async () => {
    const disabled = new NetworkAnalyticsService({
      config: { networkAnalyticsEnabled: false }, now: () => now
    });
    expect((await disabled.seriesGET({}, requestFor())).error).toEqual({ code: 'NOT_FOUND' });

    const { service } = createService();
    expect((await service.seriesGET({}, requestFor(validQuery, null))).error)
      .toEqual({ code: 'UNAUTHORIZED' });
    for (const query of [
      { ...validQuery, extra: '1' },
      { ...validQuery, metric: ['rx_bps'] },
      { ...validQuery, org: 'xyz' },
      { ...validQuery, scope: 'unknown' },
      { ...validQuery, metric: 'cpu' },
      { ...validQuery, org: undefined },
      { ...validQuery, scope: undefined },
      { ...validQuery, metric: undefined },
      { ...validQuery, from: undefined },
      { ...validQuery, to: undefined },
      { ...validQuery, interval: undefined },
      { ...validQuery, org: [org] }
    ]) {
      const response = await service.seriesGET({}, requestFor(query));
      expect(response.code).toBe(400);
      expect(response.error).toMatchObject({ code: 'BAD_REQUEST', field: expect.any(String) });
    }
  });

  test.each([
    ['org', { device }],
    ['device', { device: undefined }],
    ['device', { interface: 'eth0' }],
    ['interface', { interface: undefined }],
    ['interface', { tunnel: 'tun0' }],
    ['tunnel', { tunnel: undefined }],
    ['tunnel', { interface: 'eth0' }],
    ['health', { tunnel: 'tun0' }],
    ['application', { app: undefined }],
    ['application', { interface: 'eth0' }]
  ])('rejects invalid selector combination for %s', async (scope, changes) => {
    const { service } = createService();
    const valid = {
      org: {},
      device: { device },
      interface: { device, interface: 'eth0' },
      tunnel: { device, tunnel: 'tun0' },
      health: { device },
      application: { device, app: 'my-app' }
    };
    const query = { ...validQuery, ...valid[scope], ...changes, scope };
    query.metric = scope === 'health' ? 'cpu' : scope === 'application' ? 'reported' : 'rx_bps';
    const result = await service.seriesGET({}, requestFor(query));
    expect(result.code).toBe(400);
    expect(result.error.code).toBe('BAD_REQUEST');
  });

  test('accepts all six valid scope selector shapes and normalizes interface keys', async () => {
    const { service, devicesModel } = createService({ rows: [] });
    const selectors = {
      org: {},
      device: { device },
      interface: { device, interface: 'eth0.1' },
      tunnel: { device, tunnel: 'tun-1' },
      health: { device },
      application: { device, app: 'com.example' }
    };
    const metrics = {
      org: 'rx_bps',
      device: 'tx_pps',
      interface: 'rx_pps',
      tunnel: 'rtt',
      health: 'cpu',
      application: 'reported'
    };
    for (const scope of Object.keys(selectors)) {
      const result = await service.seriesGET({}, requestFor({
        ...validQuery,
        ...selectors[scope],
        scope,
        metric: metrics[scope]
      }));
      expect(result.code).toBe(200);
      expect(result.payload.scope).toBe(scope);
      if (scope === 'interface') expect(result.payload.subject).toBe('eth0:1');
    }
    expect(devicesModel.findOne).toHaveBeenCalled();
  });

  test('rejects invalid selectors, control characters, key length and bad bounds', async () => {
    const { service } = createService();
    const invalidQueries = [
      [{ ...validQuery, scope: 'device', device: 'x' }, 'device'],
      [{ ...validQuery, scope: 'interface', device, interface: '' }, 'interface'],
      [{ ...validQuery, scope: 'tunnel', device, tunnel: 'x\u007f' }, 'tunnel'],
      [{
        ...validQuery, scope: 'application', metric: 'reported', device, app: 'é'.repeat(65)
      }, 'app'],
      [{ ...validQuery, from: '-1' }, 'from'],
      [{ ...validQuery, from: '1.0' }, 'from'],
      [{ ...validQuery, from: '+1' }, 'from'],
      [{ ...validQuery, to: '1800000000' }, 'to'],
      [{ ...validQuery, to: '1800000900' }, 'to'],
      [{ ...validQuery, from: '1800000001' }, 'from'],
      [{ ...validQuery, to: '1800000599' }, 'to'],
      [{ ...validQuery, to: '1800086700' }, 'to']
    ];
    for (const [query, field] of invalidQueries) {
      const result = await service.seriesGET({}, requestFor(query));
      expect(result.error).toMatchObject({ code: 'BAD_REQUEST', field });
    }

    for (const [interval, span] of [
      ['300', 86400],
      ['300', 86700],
      ['3600', 2592000],
      ['3600', 2595600]
    ]) {
      const from = interval === '300' ? 1800000000 : 1799996400;
      const to = String(from + span);
      const query = { ...validQuery, from: String(from), to, interval };
      const spanLimit = interval === '300' ? 86400 : 2592000;
      const { service: ranged } = createService({ nowSeconds: Number(to) });
      const result = await ranged.seriesGET({}, requestFor(query));
      expect(result.error?.field).toBe(
        span > spanLimit ? 'to' : undefined
      );
      expect(result.code).toBe(span === spanLimit ? 200 : 400);
    }

    const exactRetentionStart = now - (300 + 8 * 86400);
    const alignedStart = Math.ceil(exactRetentionStart / 300) * 300;
    const exactBoundary = alignedStart + 300 + 8 * 86400;
    const equalNowService = createService({ nowSeconds: exactBoundary }).service;
    expect((await equalNowService.seriesGET({}, requestFor({
      ...validQuery, from: String(alignedStart), to: String(alignedStart + 300)
    }))).error.field).toBe('from');
    const finalRetainedSecond = createService({ nowSeconds: exactBoundary - 1 }).service;
    expect((await finalRetainedSecond.seriesGET({}, requestFor({
      ...validQuery, from: String(alignedStart), to: String(alignedStart + 300)
    }))).code).toBe(200);
    const alreadyExpiredBucket = createService({ nowSeconds: exactBoundary }).service;
    expect((await alreadyExpiredBucket.seriesGET({}, requestFor({
      ...validQuery,
      from: String(alignedStart - 300),
      to: String(alignedStart)
    }))).error.field).toBe('from');
  });

  test.each(['0', '01', '+1', '501', ''])('rejects invalid limit %s', async limit => {
    const { service } = createService();
    const result = await service.seriesGET({}, requestFor({ ...validQuery, limit }));
    expect(result.error).toMatchObject({ code: 'BAD_REQUEST', field: 'limit' });
  });

  test('accepts limit bounds and defaults to 200', async () => {
    for (const limit of ['1', '500', undefined]) {
      const { service, model } = createService();
      const query = { ...validQuery };
      if (limit !== undefined) query.limit = limit;
      expect((await service.seriesGET({}, requestFor(query))).code).toBe(200);
      expect(model.limits).toEqual([
        limit === undefined ? 201 : Number(limit) + 1
      ]);
    }
  });

  test('authorizes org and device scope and hides denied resources', async () => {
    const { service, getAccessTokenOrgList, devicesModel } = createService();
    await service.seriesGET({}, requestFor());
    expect(getAccessTokenOrgList).toHaveBeenCalledWith(
      expect.objectContaining({ _id: caller }), org, true
    );

    const denied = createService({ orgList: [id()] });
    expect((await denied.service.seriesGET({}, requestFor())).error).toEqual({ code: 'NOT_FOUND' });
    const failed = createService();
    failed.getAccessTokenOrgList.mockRejectedValue(new Error('lookup'));
    expect((await failed.service.seriesGET({}, requestFor())).error)
      .toEqual({ code: 'SERVICE_UNAVAILABLE' });

    const deviceQuery = { ...validQuery, scope: 'device', device, metric: 'rx_bps' };
    const absentDevice = createService({ deviceFound: false });
    expect((await absentDevice.service.seriesGET({}, requestFor(deviceQuery))).error)
      .toEqual({ code: 'NOT_FOUND' });
    expect(absentDevice.devicesModel.findOne).toHaveBeenCalledWith({
      _id: new ObjectId(device),
      org: new ObjectId(org)
    });
    expect(devicesModel.findOne).not.toHaveBeenCalled();
    const lookupFailure = createService();
    lookupFailure.devicesModel.findOne.mockRejectedValue(new Error('lookup'));
    expect((await lookupFailure.service.seriesGET({}, requestFor(deviceQuery))).error)
      .toEqual({ code: 'SERVICE_UNAVAILABLE' });

    const restrictedAppKey = createService({ orgList: [] });
    expect((await restrictedAppKey.service.seriesGET({}, requestFor(
      validQuery, { _id: caller, accessToken: true }
    ))).error)
      .toEqual({ code: 'NOT_FOUND' });
  });

  test('filters expired and mismatched rows and computes mean without rounding', async () => {
    const { service, model } = createService({
      rows: [
        makeRow(1800000000, { sum: 1, count: 3 }),
        makeRow(1800000300, { expiresAt: new Date((now - 1) * 1000) }),
        makeRow(1800000300, { scope: 'device' }),
        makeRow(1800000600)
      ]
    });
    const result = await service.seriesGET({}, requestFor());
    expect(result.code).toBe(200);
    expect(result.payload).toEqual({
      org,
      scope: 'org',
      device: null,
      subject: '',
      metric: 'rx_bps',
      from: 1800000000,
      to: 1800000600,
      interval: 300,
      points: [{ start: 1800000000, mean: 1 / 3, min: 2, max: 8, count: 3 }],
      nextCursor: null
    });
    expect(model.find).toHaveBeenCalledWith(expect.objectContaining({
      org: new ObjectId(org),
      device: null,
      start: { $gte: 1800000000, $lt: 1800000600 },
      expiresAt: { $gt: new Date(now * 1000) }
    }));
  });

  test('empty series succeeds with an empty points array', async () => {
    const { service } = createService();
    expect((await service.seriesGET({}, requestFor())).payload)
      .toMatchObject({ points: [], nextCursor: null });
  });

  test('paginates ascending with strict seek and signed filter/caller binding', async () => {
    const rows = [
      makeRow(1800000000),
      makeRow(1800000300),
      makeRow(1800000600)
    ];
    const { service, model } = createService({ rows, nowSeconds: 1800000900 });
    const query = { ...validQuery, to: '1800000900', limit: '1' };
    const first = (await service.seriesGET({}, requestFor(query))).payload;
    expect(first.points.map(point => point.start)).toEqual([1800000000]);
    expect(first.nextCursor).toEqual(expect.any(String));
    const second = (await service.seriesGET({}, requestFor({
      ...query, cursor: first.nextCursor
    }))).payload;
    expect(second.points.map(point => point.start)).toEqual([1800000300]);
    expect(model.find.mock.calls[1][0].start).toEqual({
      $gte: 1800000000, $lt: 1800000900, $gt: 1800000000
    });
    const third = (await service.seriesGET({}, requestFor({
      ...query, cursor: second.nextCursor
    }))).payload;
    expect(third.points.map(point => point.start)).toEqual([1800000600]);
    expect(third.nextCursor).toBeNull();
  });

  test('rejects cursor tampering, expiration, filter/caller mismatch and size', async () => {
    const rows = [makeRow(1800000000), makeRow(1800000300)];
    const { service } = createService({ rows, nowSeconds: 1800000900 });
    const query = { ...validQuery, to: '1800000900', limit: '1' };
    const cursor = (await service.seriesGET({}, requestFor(query))).payload.nextCursor;
    const [payload, signature] = cursor.split('.');
    const badSignature = payload + '.' + signature.slice(0, -1) +
      (signature.endsWith('A') ? 'B' : 'A');
    const alteredPayload = (payload[0] === 'A' ? 'B' : 'A') +
      payload.slice(1) + '.' + signature;
    for (const invalid of [badSignature, alteredPayload, 'x'.repeat(2049)]) {
      const result = await service.seriesGET({}, requestFor({ ...query, cursor: invalid }));
      expect(result.error).toMatchObject({ code: 'BAD_REQUEST', field: 'cursor' });
    }
    const expired = createService({ rows, nowSeconds: 1800001800 }).service;
    const expiredResult = await expired.seriesGET({}, requestFor({ ...query, cursor }));
    expect(expiredResult.error.field).toBe('cursor');
    expect((await service.seriesGET({}, requestFor({
      ...query, cursor, metric: 'tx_bps'
    })))
      .error.field).toBe('cursor');
    expect((await service.seriesGET({}, requestFor(
      { ...query, cursor }, { _id: id() }
    )))
      .error.field).toBe('cursor');
  });
});

describe('network analytics router', () => {
  let app;
  let server;
  let enabled;
  let allowed;
  let user;

  beforeEach(async () => {
    enabled = false;
    allowed = true;
    user = { _id: caller };
    app = express();
    app.use(express.json());
    app.use((req, res, next) => {
      req.user = user;
      next();
    });
    app.use(networkAnalyticsRouter({
      isEnabled: () => enabled,
      verifyPermission: () => (req, res, next) => allowed
        ? next()
        : res.status(403).json({ code: 'FORBIDDEN' })
    }));
    await new Promise(resolve => { server = app.listen(0, '127.0.0.1', resolve); });
  });

  afterEach(async () => {
    await new Promise(resolve => server.close(resolve));
  });

  async function get (path = '/series', method = 'GET') {
    const response = await fetch('http://127.0.0.1:' + server.address().port + path, { method });
    return { status: response.status, body: method === 'HEAD' ? null : await response.json() };
  }

  test('gate-off hides series, other paths, and methods without loading service', async () => {
    expect(await get()).toEqual({ status: 404, body: { code: 'NOT_FOUND' } });
    expect(await get('/other')).toEqual({ status: 404, body: { code: 'NOT_FOUND' } });
    expect(await get('/series', 'POST')).toEqual({ status: 404, body: { code: 'NOT_FOUND' } });
    expect(await get('/series', 'HEAD')).toEqual({ status: 404, body: null });
  });

  test('checks authentication then permission before the handler', async () => {
    user = null;
    expect(await get()).toEqual({ status: 401, body: { code: 'UNAUTHORIZED' } });
    user = { _id: caller };
    enabled = true;
    allowed = false;
    expect(await get()).toEqual({ status: 403, body: { code: 'FORBIDDEN' } });
  });

  test('rejects GET request bodies', async () => {
    enabled = true;
    const response = await new Promise((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1',
        port: server.address().port,
        path: '/series',
        method: 'GET',
        headers: { 'content-type': 'application/json', 'content-length': 2 }
      }, res => {
        let body = '';
        res.on('data', chunk => { body += chunk; });
        res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(body) }));
      });
      req.on('error', reject);
      req.end('{}');
    });
    expect(response).toEqual({ status: 400, body: { code: 'BAD_REQUEST' } });
  });
});
