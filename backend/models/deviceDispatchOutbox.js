// flexiWAN SD-WAN software - flexiEdge, flexiManage.
// For more information go to https://flexiwan.com
// Copyright (C) 2026  flexiWAN Ltd.

'use strict';

const mongoose = require('mongoose');
const { Schema } = mongoose;
const mainDB = require('../mongoConns.js')().getMainDB();

const OUTBOX_STATUSES = [
  'pending_enqueue',
  'queued',
  'dispatching',
  'completed',
  'failed',
  'superseded',
  'stale_rejected'
];

const OUTBOX_SIDES = ['single', 'deviceA', 'deviceB'];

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
  // Non-secret structural intent metadata only; PSKs are never stored here.
  intent: {
    type: Schema.Types.Mixed,
    default: {}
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
}, { collection: 'deviceDispatchOutbox', versionKey: false });

deviceDispatchOutboxSchema.index({ opId: 1, machineId: 1 }, { unique: true });
deviceDispatchOutboxSchema.index(
  { entityType: 1, entityId: 1, machineId: 1, revision: 1 },
  { unique: true }
);
deviceDispatchOutboxSchema.index({ entityType: 1, entityId: 1, machineId: 1, status: 1 });
deviceDispatchOutboxSchema.index({ status: 1, updatedAt: 1 });

const DeviceDispatchOutbox = mainDB.models.DeviceDispatchOutbox ||
  mainDB.model('DeviceDispatchOutbox', deviceDispatchOutboxSchema);

DeviceDispatchOutbox.OUTBOX_STATUSES = OUTBOX_STATUSES;
DeviceDispatchOutbox.OUTBOX_SIDES = OUTBOX_SIDES;

module.exports = DeviceDispatchOutbox;
