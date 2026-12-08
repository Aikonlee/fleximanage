// flexiWAN SD-WAN software - flexiEdge, flexiManage.
// For more information go to https://flexiwan.com
// Copyright (C) 2026  flexiWAN Ltd.

'use strict';

const mongoose = require('mongoose');
const { Schema } = mongoose;

const LEGACY_REPLAY_JOURNAL_COLLECTION = 'legacyReplayJournal';
const LEGACY_REPLAY_JOURNAL_MODEL_NAME = 'LegacyReplayJournal';
const LEGACY_REPLAY_JOURNAL_STATE_CLAIMED = 'claimed';
const LEGACY_REPLAY_JOURNAL_STATES = Object.freeze([LEGACY_REPLAY_JOURNAL_STATE_CLAIMED]);
const LEGACY_REPLAY_JOURNAL_SCHEMA_VERSION = 1;
const LEGACY_REPLAY_JOURNAL_UNIQUE_INDEX_NAME = 'uniq_deploymentNamespace_kueJobId';

const JOURNAL_WRITE_CONCERN = Object.freeze({ w: 'majority', j: true });
const JOURNAL_READ_PREFERENCE = 'primary';
const JOURNAL_READ_CONCERN = Object.freeze({ level: 'majority' });

const ALLOWED_JOURNAL_DOCUMENT_FIELDS = Object.freeze([
  '_id',
  'deploymentNamespace',
  'kueJobId',
  'ownerId',
  'status',
  'schemaVersion',
  'createdAt'
]);

const SAFE_IDENTIFIER_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
const CANONICAL_KUE_JOB_ID_PATTERN = /^[1-9][0-9]{0,19}$/;
const PEM_BLOCK_PATTERN = /-----BEGIN [A-Z0-9 ]+-----/i;
const JWT_PATTERN = /eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/;
const HEX_SECRET_PATTERN = /[0-9a-f]{32,}/i;
const SECRET_MARKER_PATTERN =
  /(?:^|[:/_.-])(psk|secret|password|passwd|private[_-]?key|api[_-]?key|auth[_-]?token)[:=]/i;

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
  if (typeof value !== 'string') return false;
  if (value.length === 0 || value.length > 128) return false;
  if (value !== value.trim()) return false;
  if (value.includes('..')) return false;
  if (!SAFE_IDENTIFIER_PATTERN.test(value)) return false;
  if (hasSecretLikePattern(value)) return false;
  return true;
}

function isValidCanonicalKueJobId (value) {
  if (typeof value !== 'string') return false;
  if (!CANONICAL_KUE_JOB_ID_PATTERN.test(value)) return false;
  return true;
}

// Dedicated MongoDB insert-only tombstone journal for legacy Kue job replay suppression.
//
// SECURITY & DURABILITY INVARIANTS (Stage 1):
// - Insert-only: documents are immutable tombstones; updates and deletes are forbidden.
// - Write concern: { w: 'majority', j: true } so only majority-journaled inserts confirm.
// - Read preference & concern: primary + majority so reads never observe stale/uncommitted state.
// - Unique immutable key: (deploymentNamespace, kueJobId).
// - NO TTL index (`expireAfterSeconds` MUST NEVER be attached): tombstones are retained
//   indefinitely so delayed/restarted workers can never re-acquire a permit after expiry.
// - NO task bodies, keys/PSKs/secrets, or raw error text: strict: 'throw' rejects extra fields.
// - autoIndex: false and autoCreate: false: importing/compiling this model NEVER performs
//   automatic schema migration, index creation, or live database writes.
const legacyReplayJournalSchema = new Schema({
  deploymentNamespace: {
    type: String,
    required: true,
    immutable: true,
    validate: {
      validator: isValidSafeIdentifier,
      message: 'deploymentNamespace must be a valid non-secret identifier'
    }
  },
  kueJobId: {
    type: String,
    required: true,
    immutable: true,
    validate: {
      validator: isValidCanonicalKueJobId,
      message: 'kueJobId must be a canonical positive base-10 integer string'
    }
  },
  ownerId: {
    type: String,
    required: true,
    immutable: true,
    validate: {
      validator: isValidSafeIdentifier,
      message: 'ownerId must be a valid non-secret identifier'
    }
  },
  status: {
    type: String,
    enum: LEGACY_REPLAY_JOURNAL_STATES,
    default: LEGACY_REPLAY_JOURNAL_STATE_CLAIMED,
    required: true,
    immutable: true
  },
  schemaVersion: {
    type: Number,
    enum: [LEGACY_REPLAY_JOURNAL_SCHEMA_VERSION],
    default: LEGACY_REPLAY_JOURNAL_SCHEMA_VERSION,
    required: true,
    immutable: true,
    validate: {
      validator: (v) => v === LEGACY_REPLAY_JOURNAL_SCHEMA_VERSION,
      message: 'schemaVersion must equal 1'
    }
  },
  createdAt: {
    type: Date,
    default: Date.now,
    required: true,
    immutable: true,
    validate: {
      validator: (v) => v instanceof Date && !Number.isNaN(v.getTime()),
      message: 'createdAt must be a valid Date'
    }
  }
}, {
  collection: LEGACY_REPLAY_JOURNAL_COLLECTION,
  versionKey: false,
  strict: 'throw',
  autoIndex: false,
  autoCreate: false,
  writeConcern: { w: JOURNAL_WRITE_CONCERN.w, j: JOURNAL_WRITE_CONCERN.j },
  read: JOURNAL_READ_PREFERENCE,
  readConcern: { level: JOURNAL_READ_CONCERN.level }
});

// SECURITY INVARIANT: NEVER attach `expireAfterSeconds` (TTL) to this index or schema.
legacyReplayJournalSchema.index(
  { deploymentNamespace: 1, kueJobId: 1 },
  { unique: true, name: LEGACY_REPLAY_JOURNAL_UNIQUE_INDEX_NAME }
);

function createInsertOnlyMutationError (operation) {
  const err = new Error(
    `LegacyReplayJournal is insert-only; ${operation} is forbidden to preserve tombstones`
  );
  err.name = 'LegacyReplayJournalMutationForbiddenError';
  err.code = 'JOURNAL_INSERT_ONLY_FORBIDDEN';
  return err;
}

const BLOCKED_QUERY_OPS = Object.freeze([
  'updateMany',
  'findOneAndUpdate',
  'replaceOne',
  'findOneAndReplace',
  'deleteMany',
  'findOneAndDelete',
  'findOneAndRemove'
]);

const BLOCKED_DOC_AND_QUERY_OPS = Object.freeze([
  'updateOne',
  'deleteOne'
]);

for (const op of BLOCKED_QUERY_OPS) {
  legacyReplayJournalSchema.pre(op, function () {
    throw createInsertOnlyMutationError(op);
  });
}

for (const op of BLOCKED_DOC_AND_QUERY_OPS) {
  legacyReplayJournalSchema.pre(op, { document: true, query: true }, function () {
    throw createInsertOnlyMutationError(op);
  });
}

legacyReplayJournalSchema.pre('save', function () {
  if (!this.isNew) {
    throw createInsertOnlyMutationError('save(existing)');
  }
});

function createLegacyReplayJournalModel (connection) {
  if (!connection || typeof connection.model !== 'function') {
    throw new Error('A valid Mongoose connection is required to create LegacyReplayJournal model');
  }
  return (connection.models && connection.models[LEGACY_REPLAY_JOURNAL_MODEL_NAME]) ||
    connection.model(LEGACY_REPLAY_JOURNAL_MODEL_NAME, legacyReplayJournalSchema);
}

// Lazily resolves mainDB ONLY when invoked so importing this module NEVER connects to default
// MongoDB or triggers any schema/index side effects.
function getLegacyReplayJournalModel () {
  const mainDB = require('../mongoConns.js')().getMainDB();
  return createLegacyReplayJournalModel(mainDB);
}

module.exports = {
  LEGACY_REPLAY_JOURNAL_COLLECTION,
  LEGACY_REPLAY_JOURNAL_MODEL_NAME,
  LEGACY_REPLAY_JOURNAL_STATE_CLAIMED,
  LEGACY_REPLAY_JOURNAL_STATES,
  LEGACY_REPLAY_JOURNAL_SCHEMA_VERSION,
  LEGACY_REPLAY_JOURNAL_UNIQUE_INDEX_NAME,
  JOURNAL_WRITE_CONCERN,
  JOURNAL_READ_PREFERENCE,
  JOURNAL_READ_CONCERN,
  ALLOWED_JOURNAL_DOCUMENT_FIELDS,
  SAFE_IDENTIFIER_PATTERN,
  CANONICAL_KUE_JOB_ID_PATTERN,
  hasSecretLikePattern,
  isValidSafeIdentifier,
  isValidCanonicalKueJobId,
  legacyReplayJournalSchema,
  createLegacyReplayJournalModel,
  getLegacyReplayJournalModel
};
