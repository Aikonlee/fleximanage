// flexiWAN SD-WAN software - flexiEdge, flexiManage.
// For more information go to https://flexiwan.com
// Copyright (C) 2026  flexiWAN Ltd.

'use strict';

const mongoose = require('mongoose');
const { Schema } = mongoose;
const mainDB = require('../mongoConns.js')().getMainDB();

const CUTOVER_SCOPES = Object.freeze(['tunnelEndpointReprovision']);
const CUTOVER_MODES = Object.freeze(['legacy', 'draining', 'fenced_only']);
const WORKER_ROLES = Object.freeze(['all', 'producer', 'broker']);
const WORKER_STATUSES = Object.freeze(['active', 'draining', 'stopped']);

const oldWorkerEvidenceSchema = new Schema({
  workerId: {
    type: String,
    required: true,
    trim: true
  },
  verifiedRetired: {
    type: Boolean,
    required: true
  },
  verificationMethod: {
    type: String,
    required: true,
    trim: true
  },
  evidenceRef: {
    type: String,
    required: true,
    trim: true
  },
  verifiedAt: {
    type: Date,
    required: true
  }
}, { _id: false });

const quiescenceGateSchema = new Schema({
  attested: {
    type: Boolean,
    default: false,
    required: true
  },
  attestedBy: {
    type: String,
    default: '',
    trim: true
  },
  attestedAt: {
    type: Date,
    default: null
  },
  drainingEpoch: {
    type: Number,
    default: null,
    validate: {
      validator: (v) => v === null || (Number.isInteger(v) && v >= 1),
      message: 'drainingEpoch must be null or a positive integer'
    }
  },
  oldWorkersTerminatedConfirmed: {
    type: Boolean,
    default: false,
    required: true
  },
  kueDrainVerifiedConfirmed: {
    type: Boolean,
    default: false,
    required: true
  },
  attestationTicket: {
    type: String,
    default: '',
    trim: true
  },
  notes: {
    type: String,
    default: '',
    trim: true
  },
  expectedNewWorkerIds: {
    type: [String],
    default: []
  },
  expectedOldWorkerIds: {
    type: [String],
    default: []
  },
  oldWorkerEvidence: {
    type: [oldWorkerEvidenceSchema],
    default: []
  },
  // Honest disclosure: MongoDB only stores and structurally validates operator-supplied
  // inventory/evidence metadata; it CANNOT prove OS process termination out-of-band.
  operatorEvidenceUnverifiableByDb: {
    type: Boolean,
    default: true,
    required: true
  }
}, { _id: false });

const dispatchCutoverStateSchema = new Schema({
  scope: {
    type: String,
    enum: CUTOVER_SCOPES,
    required: true,
    trim: true
  },
  mode: {
    type: String,
    enum: CUTOVER_MODES,
    default: 'legacy',
    required: true
  },
  epoch: {
    type: Number,
    default: 0,
    required: true,
    min: 0,
    validate: {
      validator: (v) => Number.isInteger(v) && v >= 0,
      message: 'epoch must be a non-negative integer'
    }
  },
  minGuardVersion: {
    type: Number,
    default: 1,
    required: true,
    min: 1,
    validate: {
      validator: (v) => Number.isInteger(v) && v >= 1,
      message: 'minGuardVersion must be a positive integer'
    }
  },
  drainingStartedAt: {
    type: Date,
    default: null
  },
  fencedOnlyActivatedAt: {
    type: Date,
    default: null
  },
  quiescenceGate: {
    type: quiescenceGateSchema,
    default: () => ({})
  },
  updatedBy: {
    type: String,
    default: '',
    trim: true
  },
  lastTransitionReason: {
    type: String,
    default: '',
    trim: true
  },
  registrationSeq: {
    type: Number,
    default: 0,
    min: 0,
    validate: {
      validator: (v) => Number.isInteger(v) && v >= 0,
      message: 'registrationSeq must be a non-negative integer'
    }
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
  collection: 'dispatchCutoverState',
  versionKey: false,
  autoIndex: false,
  autoCreate: false
});

dispatchCutoverStateSchema.index({ scope: 1 }, { unique: true });

const dispatchWorkerCapabilitySchema = new Schema({
  workerId: {
    type: String,
    required: true,
    trim: true
  },
  scope: {
    type: String,
    enum: CUTOVER_SCOPES,
    default: 'tunnelEndpointReprovision',
    required: true,
    trim: true
  },
  role: {
    type: String,
    enum: WORKER_ROLES,
    default: 'all',
    required: true
  },
  supportsCutoverGuard: {
    type: Boolean,
    required: true
  },
  guardVersion: {
    type: Number,
    required: true,
    min: 0,
    validate: {
      validator: (v) => Number.isInteger(v) && v >= 0,
      message: 'guardVersion must be a non-negative integer'
    }
  },
  cutoverGuardEnabled: {
    type: Boolean,
    required: true
  },
  preDispatchFenceEnabled: {
    type: Boolean,
    required: true
  },
  outboxRelayEnabled: {
    type: Boolean,
    required: true
  },
  processStartedAt: {
    type: Date,
    default: Date.now,
    required: true
  },
  lastHeartbeatAt: {
    type: Date,
    default: Date.now,
    required: true
  },
  observedCutoverMode: {
    type: String,
    enum: CUTOVER_MODES,
    default: 'legacy'
  },
  observedCutoverEpoch: {
    type: Number,
    default: 0,
    min: 0,
    validate: {
      validator: (v) => v === null || v === undefined || (Number.isInteger(v) && v >= 0),
      message: 'observedCutoverEpoch must be a non-negative integer'
    }
  },
  heartbeatSeq: {
    type: Number,
    default: 0,
    min: 0,
    validate: {
      validator: (v) => v === null || v === undefined || (Number.isInteger(v) && v >= 0),
      message: 'heartbeatSeq must be a non-negative integer'
    }
  },
  status: {
    type: String,
    enum: WORKER_STATUSES,
    default: 'active',
    required: true
  },
  stoppedAt: {
    type: Date,
    default: null
  },
  stopReason: {
    type: String,
    default: '',
    trim: true
  },
  stoppedCleanly: {
    type: Boolean,
    default: false
  },
  updatedAt: {
    type: Date,
    default: Date.now
  }
}, {
  collection: 'dispatchWorkerCapability',
  versionKey: false,
  autoIndex: false,
  autoCreate: false
});

// SECURITY INVARIANT: NEVER attach a MongoDB TTL index (`expireAfterSeconds`) to
// `dispatchWorkerCapability`. TTL expiry / registry absence must NEVER be treated as proof
// that an old worker process has stopped.
dispatchWorkerCapabilitySchema.index({ workerId: 1 }, { unique: true });
dispatchWorkerCapabilitySchema.index({ scope: 1, status: 1 });

const dispatchCutoverMarkerSchema = new Schema({
  scope: {
    type: String,
    enum: CUTOVER_SCOPES,
    required: true,
    trim: true
  },
  highestMode: {
    type: String,
    enum: CUTOVER_MODES,
    default: 'legacy',
    required: true
  },
  highestEpoch: {
    type: Number,
    default: 0,
    required: true,
    min: 0,
    validate: {
      validator: (v) => Number.isInteger(v) && v >= 0,
      message: 'highestEpoch must be a non-negative integer'
    }
  },
  highestRank: {
    type: Number,
    default: 0,
    required: true,
    min: 0,
    max: 2,
    validate: {
      validator: (v) => Number.isInteger(v) && v >= 0 && v <= 2,
      message: 'highestRank must be an integer between 0 and 2'
    }
  },
  baselineInitialized: {
    type: Boolean,
    default: true,
    required: true
  },
  baselineInitializedAt: {
    type: Date,
    default: Date.now,
    required: true
  },
  lastAdvancedAt: {
    type: Date,
    default: null
  },
  updatedBy: {
    type: String,
    default: '',
    trim: true
  },
  lastTransitionReason: {
    type: String,
    default: '',
    trim: true
  },
  updatedAt: {
    type: Date,
    default: Date.now
  }
}, {
  collection: 'dispatchCutoverMarker',
  versionKey: false,
  autoIndex: false,
  autoCreate: false
});

dispatchCutoverMarkerSchema.index({ scope: 1 }, { unique: true });

const DispatchCutoverState = mainDB.models.DispatchCutoverState ||
  mainDB.model('DispatchCutoverState', dispatchCutoverStateSchema);

const DispatchCutoverMarker = mainDB.models.DispatchCutoverMarker ||
  mainDB.model('DispatchCutoverMarker', dispatchCutoverMarkerSchema);

const DispatchWorkerCapability = mainDB.models.DispatchWorkerCapability ||
  mainDB.model('DispatchWorkerCapability', dispatchWorkerCapabilitySchema);

module.exports = {
  DispatchCutoverState,
  DispatchCutoverMarker,
  DispatchWorkerCapability,
  CUTOVER_SCOPES,
  CUTOVER_MODES,
  WORKER_ROLES,
  WORKER_STATUSES
};
