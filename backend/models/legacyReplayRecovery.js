// flexiWAN SD-WAN software - flexiEdge, flexiManage.
// For more information go to https://flexiwan.com
// Copyright (C) 2026  flexiWAN Ltd.

'use strict';

const mongoose = require('mongoose');
const { Schema } = mongoose;

const LEGACY_REPLAY_RECOVERY_COLLECTION = 'legacyReplayRecovery';
const LEGACY_REPLAY_RECOVERY_MODEL_NAME = 'LegacyReplayRecovery';
const LEGACY_REPLAY_RECOVERY_SCHEMA_VERSION = 1;
const LEGACY_REPLAY_RECOVERY_UNIQUE_INDEX_NAME = 'uniq_deploymentNamespace_kueJobId';
const LEGACY_REPLAY_RECOVERY_STATUSES = Object.freeze([
  'reserved',
  'armed',
  'held',
  'retired'
]);
const LEGACY_REPLAY_RECOVERY_DISPOSITIONS = Object.freeze([
  'unresolved',
  'suppressed',
  'recovered',
  'manual_review'
]);
const LEGACY_REPLAY_RECOVERY_CLEANUP_PROGRESS = Object.freeze([
  'not_started',
  'pending',
  'complete',
  'blocked'
]);

const RECOVERY_WRITE_CONCERN = Object.freeze({ w: 'majority', j: true });
const RECOVERY_READ_PREFERENCE = 'primary';
const RECOVERY_READ_CONCERN = Object.freeze({ level: 'majority' });

const SAFE_IDENTIFIER_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
const CANONICAL_KUE_JOB_ID_PATTERN = /^[1-9][0-9]{0,19}$/;
const PEM_BLOCK_PATTERN = /-----BEGIN [A-Z0-9 ]+-----/i;
const JWT_PATTERN = /eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/;
const HEX_SECRET_PATTERN = /[0-9a-f]{32,}/i;
const SECRET_MARKER_PATTERN =
  /(?:^|[:/_.-])(psk|secret|password|passwd|private[_-]?key|api[_-]?key|auth[_-]?token)[:=]/i;

const ALLOWED_RECOVERY_DOCUMENT_FIELDS = Object.freeze([
  '_id',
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
  'status',
  'disposition',
  'cleanupProgress',
  'permitMintedAt',
  'version',
  'schemaVersion',
  'createdAt',
  'updatedAt'
]);

function hasSecretLikePattern (value) {
  if (typeof value !== 'string') return false;
  return (
    PEM_BLOCK_PATTERN.test(value) ||
    JWT_PATTERN.test(value) ||
    HEX_SECRET_PATTERN.test(value) ||
    SECRET_MARKER_PATTERN.test(value)
  );
}

function isValidSafeIdentifier (value) {
  return typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 128 &&
    value === value.trim() &&
    !value.includes('..') &&
    SAFE_IDENTIFIER_PATTERN.test(value) &&
    !hasSecretLikePattern(value);
}

function isValidCanonicalKueJobId (value) {
  return typeof value === 'string' && CANONICAL_KUE_JOB_ID_PATTERN.test(value);
}

const immutableIdentifier = (message) => ({
  type: String,
  required: true,
  immutable: true,
  validate: {
    validator: isValidSafeIdentifier,
    message
  }
});

// Separate mutable recovery coordination from the permanent insert-only replay tombstone.
// This schema intentionally provides no transition or cleanup API until a recovery change
// can atomically commit the existing claim and recovery record in one MongoDB transaction.
const legacyReplayRecoverySchema = new Schema({
  deploymentNamespace: immutableIdentifier(
    'deploymentNamespace must be a valid non-secret identifier'
  ),
  kueJobId: {
    type: String,
    required: true,
    immutable: true,
    validate: {
      validator: isValidCanonicalKueJobId,
      message: 'kueJobId must be a canonical positive base-10 integer string'
    }
  },
  ownerExecutionToken: immutableIdentifier(
    'ownerExecutionToken must be a valid non-secret identifier'
  ),
  organizationId: immutableIdentifier(
    'organizationId must be a valid non-secret identifier'
  ),
  tunnelId: immutableIdentifier('tunnelId must be a valid non-secret identifier'),
  generation: {
    type: Number,
    required: true,
    immutable: true,
    min: 0,
    validate: {
      validator: Number.isSafeInteger,
      message: 'generation must be a non-negative safe integer'
    }
  },
  operationId: immutableIdentifier('operationId must be a valid non-secret identifier'),
  action: immutableIdentifier('action must be a valid non-secret identifier'),
  side: immutableIdentifier('side must be a valid non-secret identifier'),
  machineId: immutableIdentifier('machineId must be a valid non-secret identifier'),
  status: {
    type: String,
    enum: LEGACY_REPLAY_RECOVERY_STATUSES,
    default: 'reserved',
    required: true
  },
  disposition: {
    type: String,
    enum: LEGACY_REPLAY_RECOVERY_DISPOSITIONS,
    default: 'unresolved',
    required: true
  },
  cleanupProgress: {
    type: String,
    enum: LEGACY_REPLAY_RECOVERY_CLEANUP_PROGRESS,
    default: 'not_started',
    required: true
  },
  permitMintedAt: {
    type: Date,
    default: null
  },
  version: {
    type: Number,
    default: 0,
    required: true,
    min: 0,
    validate: {
      validator: Number.isSafeInteger,
      message: 'version must be a non-negative safe integer'
    }
  },
  schemaVersion: {
    type: Number,
    enum: [LEGACY_REPLAY_RECOVERY_SCHEMA_VERSION],
    default: LEGACY_REPLAY_RECOVERY_SCHEMA_VERSION,
    required: true,
    immutable: true
  }
}, {
  collection: LEGACY_REPLAY_RECOVERY_COLLECTION,
  versionKey: false,
  timestamps: true,
  strict: 'throw',
  autoIndex: false,
  autoCreate: false,
  read: RECOVERY_READ_PREFERENCE,
  readConcern: { level: RECOVERY_READ_CONCERN.level }
});

// No TTL: recovery evidence must remain available for reconciliation and audit.
legacyReplayRecoverySchema.index(
  { deploymentNamespace: 1, kueJobId: 1 },
  { unique: true, name: LEGACY_REPLAY_RECOVERY_UNIQUE_INDEX_NAME }
);

function createLegacyReplayRecoveryModel (connection) {
  if (!connection || typeof connection.model !== 'function') {
    throw new Error('A valid Mongoose connection is required to create LegacyReplayRecovery model');
  }
  return (connection.models && connection.models[LEGACY_REPLAY_RECOVERY_MODEL_NAME]) ||
    connection.model(LEGACY_REPLAY_RECOVERY_MODEL_NAME, legacyReplayRecoverySchema);
}

function getLegacyReplayRecoveryModel () {
  const mainDB = require('../mongoConns.js')().getMainDB();
  return createLegacyReplayRecoveryModel(mainDB);
}

module.exports = {
  LEGACY_REPLAY_RECOVERY_COLLECTION,
  LEGACY_REPLAY_RECOVERY_MODEL_NAME,
  LEGACY_REPLAY_RECOVERY_SCHEMA_VERSION,
  LEGACY_REPLAY_RECOVERY_UNIQUE_INDEX_NAME,
  LEGACY_REPLAY_RECOVERY_STATUSES,
  LEGACY_REPLAY_RECOVERY_DISPOSITIONS,
  LEGACY_REPLAY_RECOVERY_CLEANUP_PROGRESS,
  RECOVERY_WRITE_CONCERN,
  RECOVERY_READ_PREFERENCE,
  RECOVERY_READ_CONCERN,
  ALLOWED_RECOVERY_DOCUMENT_FIELDS,
  SAFE_IDENTIFIER_PATTERN,
  CANONICAL_KUE_JOB_ID_PATTERN,
  hasSecretLikePattern,
  isValidSafeIdentifier,
  isValidCanonicalKueJobId,
  legacyReplayRecoverySchema,
  createLegacyReplayRecoveryModel,
  getLegacyReplayRecoveryModel
};
