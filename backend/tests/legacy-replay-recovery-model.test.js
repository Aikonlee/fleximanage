/** @jest-environment node */
'use strict';

const mongoose = require('mongoose');

const mockMongoConnsFactory = jest.fn(() => {
  throw new Error('Default mongoConns() MUST NOT be called in offline recovery model tests');
});
jest.mock('../mongoConns', () => mockMongoConnsFactory);

const {
  LEGACY_REPLAY_RECOVERY_COLLECTION,
  LEGACY_REPLAY_RECOVERY_SCHEMA_VERSION,
  LEGACY_REPLAY_RECOVERY_UNIQUE_INDEX_NAME,
  LEGACY_REPLAY_RECOVERY_STATUSES,
  ALLOWED_RECOVERY_DOCUMENT_FIELDS,
  legacyReplayRecoverySchema,
  createLegacyReplayRecoveryModel,
  isValidSafeIdentifier
} = require('../models/legacyReplayRecovery');

function makeValidRecovery (overrides = {}) {
  return {
    deploymentNamespace: 'test:deviceq',
    kueJobId: '4012',
    ownerExecutionToken: 'worker:execution-9',
    organizationId: 'org-17',
    tunnelId: 'tunnel-22',
    generation: 4,
    operationId: 'operation-3',
    action: 'reprovision',
    side: 'local',
    machineId: 'machine-5',
    ...overrides
  };
}

describe('LegacyReplayRecovery model (offline)', () => {
  test('imports without opening the default MongoDB connection', () => {
    expect(mockMongoConnsFactory).not.toHaveBeenCalled();
  });

  test('declares unique scope/job identity, immutable operation binding, and no TTL', () => {
    expect(legacyReplayRecoverySchema.get('collection'))
      .toBe(LEGACY_REPLAY_RECOVERY_COLLECTION);
    expect(legacyReplayRecoverySchema.get('strict')).toBe('throw');
    expect(legacyReplayRecoverySchema.get('autoIndex')).toBe(false);
    expect(legacyReplayRecoverySchema.get('autoCreate')).toBe(false);
    expect(legacyReplayRecoverySchema.get('writeConcern')).toBeUndefined();
    expect(legacyReplayRecoverySchema.get('read')).toBe('primary');
    expect(legacyReplayRecoverySchema.get('readConcern')).toEqual({ level: 'majority' });

    const [identityIndex] = legacyReplayRecoverySchema.indexes();
    expect(identityIndex).toEqual([
      { deploymentNamespace: 1, kueJobId: 1 },
      { unique: true, name: LEGACY_REPLAY_RECOVERY_UNIQUE_INDEX_NAME, background: true }
    ]);
    expect(legacyReplayRecoverySchema.indexes().flatMap(([, options]) =>
      Object.keys(options)
    )).not.toContain('expireAfterSeconds');

    for (const field of [
      'deploymentNamespace',
      'kueJobId',
      'ownerExecutionToken',
      'organizationId',
      'tunnelId',
      'generation',
      'operationId',
      'action',
      'side',
      'machineId',
      'schemaVersion'
    ]) {
      expect(legacyReplayRecoverySchema.path(field).options.immutable).toBe(true);
    }
  });

  test('validates metadata and defaults without allowing task or secret payload fields', () => {
    const Recovery = createLegacyReplayRecoveryModel(mongoose.createConnection());
    const recovery = new Recovery(makeValidRecovery());

    expect(recovery.validateSync()).toBeUndefined();
    expect(recovery.status).toBe('reserved');
    expect(recovery.disposition).toBe('unresolved');
    expect(recovery.cleanupProgress).toBe('not_started');
    expect(recovery.permitMintedAt).toBeNull();
    expect(recovery.version).toBe(0);
    expect(recovery.schemaVersion).toBe(LEGACY_REPLAY_RECOVERY_SCHEMA_VERSION);
    const storedFields = Object.keys(recovery.toObject());
    expect(storedFields.every((field) => ALLOWED_RECOVERY_DOCUMENT_FIELDS.includes(field)))
      .toBe(true);
    expect(storedFields).toContain('deploymentNamespace');
    expect(storedFields).toContain('operationId');
    expect(isValidSafeIdentifier('psk:secret-value')).toBe(false);

    for (const forbidden of [
      { psk: 'must-not-persist' },
      { task: { body: 'must-not-persist' } },
      { error: 'raw error text' },
      { acknowledgement: { body: 'must-not-persist' } }
    ]) {
      expect(() => new Recovery(makeValidRecovery(forbidden))).toThrow();
    }
  });

  test.each(LEGACY_REPLAY_RECOVERY_STATUSES)('accepts recovery status %s', (status) => {
    const Recovery = createLegacyReplayRecoveryModel(mongoose.createConnection());
    expect(new Recovery(makeValidRecovery({ status })).validateSync()).toBeUndefined();
  });

  test.each([
    ['status', 'complete'],
    ['disposition', 'send_payload'],
    ['cleanupProgress', 'scrubbed_with_task_body']
  ])('rejects invalid %s value', (field, value) => {
    const Recovery = createLegacyReplayRecoveryModel(mongoose.createConnection());
    expect(new Recovery(makeValidRecovery({ [field]: value })).validateSync().errors[field])
      .toBeDefined();
  });

  test.each([
    { deploymentNamespace: '  test:deviceq' },
    { kueJobId: '0007' },
    { ownerExecutionToken: 'eyJabcdefghijk.abcdefghijk.abcdefghijk' },
    { generation: -1 },
    { generation: 1.5 },
    { version: 1.5 }
  ])('rejects invalid recovery metadata %j', (override) => {
    const Recovery = createLegacyReplayRecoveryModel(mongoose.createConnection());
    expect(new Recovery(makeValidRecovery(override)).validateSync()).toBeDefined();
  });
});
