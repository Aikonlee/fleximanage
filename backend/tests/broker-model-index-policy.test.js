/** @jest-environment node */
'use strict';

// Focused OFF-path invariant guard: the dispatch/outbox model schemas must never
// trigger automatic collection creation or index builds on connection, even when
// broker.js / expressserver.js require these modules with every flag OFF.
// This test does NOT create model instances or connect to MongoDB.

const mongoose = require('mongoose');

const loadModels = () => {
  const isolatedConn = mongoose.createConnection();
  let outboxModel;
  let cutoverModels;
  jest.isolateModules(() => {
    jest.doMock('../mongoConns.js', () => () => ({
      getMainDB: () => isolatedConn
    }));
    outboxModel = require('../models/deviceDispatchOutbox');
    cutoverModels = require('../models/dispatchCutoverState');
  });
  return { outboxModel, cutoverModels };
};

const normalizeFields = (fields) => {
  // schema.indexes() returns [{ field: 1 }, options]; compare a stable string form.
  return Object.entries(fields)
    .map(([key, dir]) => `${key}:${dir}`)
    .join(',');
};

const expectUniqueIndex = (schema, expectedFields) => {
  const match = schema.indexes().find(
    ([fields, options]) =>
      options &&
      options.unique &&
      normalizeFields(fields) === normalizeFields(expectedFields)
  );
  expect(match).toBeDefined();
};

describe('dispatch/outbox model index policy', () => {
  let outboxModel;
  let cutoverModels;

  beforeAll(() => {
    ({ outboxModel, cutoverModels } = loadModels());
  });

  const schemas = () => [
    ['deviceDispatchOutboxSchema', outboxModel.schema],
    ['dispatchCutoverStateSchema', cutoverModels.DispatchCutoverState.schema],
    ['dispatchWorkerCapabilitySchema', cutoverModels.DispatchWorkerCapability.schema],
    ['dispatchCutoverMarkerSchema', cutoverModels.DispatchCutoverMarker.schema]
  ];

  test.each([
    'deviceDispatchOutboxSchema',
    'dispatchCutoverStateSchema',
    'dispatchWorkerCapabilitySchema',
    'dispatchCutoverMarkerSchema'
  ])('%s disables autoIndex and autoCreate', (name) => {
    const entry = schemas().find(([schemaName]) => schemaName === name);
    expect(entry).toBeDefined();
    const schema = entry[1];
    expect(schema.options.autoIndex).toBe(false);
    expect(schema.options.autoCreate).toBe(false);
  });

  test('deviceDispatchOutbox keeps its unique indexes', () => {
    const schema = outboxModel.schema;
    expectUniqueIndex(schema, { opId: 1, machineId: 1 });
    expectUniqueIndex(schema, {
      entityType: 1,
      entityId: 1,
      machineId: 1,
      revision: 1
    });
  });

  test('dispatchCutoverState keeps its unique scope index', () => {
    expectUniqueIndex(cutoverModels.DispatchCutoverState.schema, { scope: 1 });
  });

  test('dispatchWorkerCapability keeps its unique workerId index', () => {
    expectUniqueIndex(cutoverModels.DispatchWorkerCapability.schema, { workerId: 1 });
  });

  test('dispatchCutoverMarker keeps its unique scope index', () => {
    expectUniqueIndex(cutoverModels.DispatchCutoverMarker.schema, { scope: 1 });
  });
});
