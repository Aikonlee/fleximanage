// flexiWAN SD-WAN software - flexiEdge, flexiManage.
// For more information go to https://flexiwan.com
// Copyright (C) 2026  flexiWAN Ltd.

'use strict';

const mongoose = require('mongoose');
const { Schema } = mongoose;
const mainDB = require('../mongoConns.js')().getMainDB();
const { validateOutboxIntent } = require('../broker/dispatchOutbox');

const OUTBOX_STATUSES = [
  'pending_enqueue',
  'queued',
  'dispatching',
  'completed',
  'failed',
  'ambiguous',
  'superseded',
  'stale_rejected'
];

const OUTBOX_SIDES = ['single', 'deviceA', 'deviceB'];

const COMPLETION_PROJECTION_STATES = [
  'pending',
  'applied',
  'escalated'
];

const deviceDispatchOutboxSchema = new Schema({
  opId: {
    type: String,
    required: true,
    trim: true
  },
  org: {
    type: String,
    required: true,
    trim: true
  },
  entityType: {
    type: String,
    required: true,
    trim: true
  },
  entityId: {
    type: String,
    required: true,
    trim: true
  },
  machineId: {
    type: String,
    required: true,
    trim: true
  },
  side: {
    type: String,
    enum: OUTBOX_SIDES,
    default: 'single'
  },
  revision: {
    type: Number,
    required: true,
    min: 1,
    validate: {
      validator: (v) => Number.isInteger(v) && v >= 1,
      message: 'revision must be a positive integer'
    }
  },
  action: {
    type: String,
    required: true,
    trim: true
  },
  status: {
    type: String,
    enum: OUTBOX_STATUSES,
    default: 'pending_enqueue',
    required: true
  },
  // Strict allowlisted non-secret scalar intent metadata only; nested payloads & PSKs forbidden.
  intent: {
    type: Schema.Types.Mixed,
    default: () => ({}),
    validate: {
      validator: (v) => {
        try {
          validateOutboxIntent(v);
          return true;
        } catch (_err) {
          return false;
        }
      },
      message: 'intent must contain only allowlisted non-secret scalar metadata fields'
    }
  },
  kueJobId: {
    type: String,
    default: null
  },
  enqueueAttempts: {
    type: Number,
    default: 0
  },
  lastEnqueueError: {
    type: String,
    default: ''
  },
  relayToken: {
    type: String,
    default: null
  },
  relayLeaseExpiresAt: {
    type: Date,
    default: null
  },
  nextEnqueueAt: {
    type: Date,
    default: null
  },
  lastRelayAt: {
    type: Date,
    default: null
  },
  leaseRecoveredAt: {
    type: Date,
    default: null
  },
  dispatchToken: {
    type: String,
    default: null
  },
  dispatchLeaseExpiresAt: {
    type: Date,
    default: null
  },
  dispatchedAt: {
    type: Date,
    default: null
  },
  completedAt: {
    type: Date,
    default: null
  },
  completedTaskCount: {
    type: Number,
    default: 0,
    min: 0
  },
  totalTaskCount: {
    type: Number,
    default: 0,
    min: 0
  },
  requiresSyncBarrier: {
    type: Boolean,
    default: false
  },
  syncBarrierClearedAt: {
    type: Date,
    default: null
  },
  completionAppliedAt: {
    type: Date,
    default: null
  },
  completionLastError: {
    type: String,
    default: ''
  },
  completionAttempts: {
    type: Number,
    default: 0,
    min: 0
  },
  nextCompletionRetryAt: {
    type: Date,
    default: null
  },
  completionState: {
    type: String,
    enum: COMPLETION_PROJECTION_STATES,
    default: 'pending',
    required: true
  },
  completionClaimToken: {
    type: String,
    default: null
  },
  completionLeaseExpiresAt: {
    type: Date,
    default: null
  },
  completionLeaseRecoveredAt: {
    type: Date,
    default: null
  },
  completionEscalatedAt: {
    type: Date,
    default: null
  },
  completionEscalationReason: {
    type: String,
    default: ''
  },
  lastError: {
    type: String,
    default: ''
  },
  createdAt: {
    type: Date,
    default: Date.now
  },
  updatedAt: {
    type: Date,
    default: Date.now
  }
}, {
  collection: 'deviceDispatchOutbox',
  versionKey: false,
  autoIndex: false,
  autoCreate: false
});

deviceDispatchOutboxSchema.index({ opId: 1, machineId: 1 }, { unique: true });
deviceDispatchOutboxSchema.index(
  { entityType: 1, entityId: 1, machineId: 1, revision: 1 },
  { unique: true }
);
deviceDispatchOutboxSchema.index({ entityType: 1, entityId: 1, machineId: 1, status: 1 });
deviceDispatchOutboxSchema.index({ status: 1, updatedAt: 1 });
deviceDispatchOutboxSchema.index({ status: 1, dispatchLeaseExpiresAt: 1 });
deviceDispatchOutboxSchema.index({
  status: 1,
  nextEnqueueAt: 1,
  relayLeaseExpiresAt: 1,
  createdAt: 1
});
deviceDispatchOutboxSchema.index({
  status: 1,
  completionAppliedAt: 1,
  completionEscalatedAt: 1,
  nextCompletionRetryAt: 1,
  completionLeaseExpiresAt: 1,
  updatedAt: 1
});
deviceDispatchOutboxSchema.index({
  status: 1,
  completionAppliedAt: 1,
  completionLeaseExpiresAt: 1
});
deviceDispatchOutboxSchema.index({
  completionState: 1,
  completionEscalatedAt: 1
});

const DeviceDispatchOutbox = mainDB.models.DeviceDispatchOutbox ||
  mainDB.model('DeviceDispatchOutbox', deviceDispatchOutboxSchema);

DeviceDispatchOutbox.OUTBOX_STATUSES = OUTBOX_STATUSES;
DeviceDispatchOutbox.OUTBOX_SIDES = OUTBOX_SIDES;
DeviceDispatchOutbox.COMPLETION_PROJECTION_STATES = COMPLETION_PROJECTION_STATES;

module.exports = DeviceDispatchOutbox;
