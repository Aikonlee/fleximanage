// flexiWAN SD-WAN software - flexiEdge, flexiManage.
// For more information go to https://flexiwan.com
// Copyright (C) 2019  flexiWAN Ltd.

// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as
// published by the Free Software Foundation, either version 3 of the
// License, or (at your option) any later version.

// This program is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.

// You should have received a copy of the GNU Affero General Public License
// along with this program.  If not, see <https://www.gnu.org/licenses/>.

const mongoose = require('mongoose');
const Schema = mongoose.Schema;
const mongoConns = require('../mongoConns.js')();
const { pendingSchema } = require('./schemas/pendingSchema');
const validators = require('./validators');

// Tunnels params schema
const tunnelKeysSchema = new Schema({
  _id: false,
  key1: {
    type: String,
    default: '',
    required: true
  },
  key2: {
    type: String,
    default: '',
    required: true
  },
  key3: {
    type: String,
    default: '',
    required: true
  },
  key4: {
    type: String,
    default: '',
    required: true
  }
});

// Tunnel advanced options schema
const tunnelAdvancedOptionsSchema = new Schema({
  _id: false,
  // MTU of the tunnel
  mtu: {
    type: String,
    default: ''
  },
  // TCP MSS Clamping
  mssClamp: {
    type: String,
    enum: ['', 'yes', 'no'],
    default: ''
  },
  // OSPF cost
  ospfCost: {
    type: String,
    default: ''
  },
  // OSPF area
  ospfArea: {
    type: String,
    default: '',
    validate: {
      validator: validators.validateOSPFArea,
      message: 'area should be a valid number'
    }
  },
  routing: {
    type: String,
    enum: ['ospf', 'bgp'],
    default: 'ospf'
  },
  // Explicit per-tunnel opt-in allowing direct private IPv4 endpoints when both
  // peers share the exact same private subnet and gateway despite differing PublicIPs.
  usePrivateEndpoints: {
    type: Boolean,
    default: false
  }
});

const notificationsSchema = new Schema(
  {
    warningThreshold: { type: Number, default: null },
    criticalThreshold: { type: Number, default: null }
  }
);

const OUTBOX_RECORD_ID_PATTERN = /^[a-fA-F0-9]{24}$/;

const endpointReprovisionOutcomeReceiptSchema = new Schema({
  _id: false,
  deliveryId: {
    type: String,
    required: true,
    trim: true
  },
  outboxRecordId: {
    type: String,
    required: true,
    trim: true,
    validate: {
      validator: (v) => typeof v === 'string' && OUTBOX_RECORD_ID_PATTERN.test(v),
      message: 'outboxRecordId must be a valid 24-hex immutable outbox row ID'
    }
  },
  operationId: {
    type: String,
    required: true
  },
  dispatchRevision: {
    type: Number,
    required: true
  },
  lifecycleGeneration: {
    type: Number,
    required: true
  },
  action: {
    type: String,
    enum: ['reprovision', 'rollback'],
    required: true
  },
  side: {
    type: String,
    enum: ['deviceA', 'deviceB'],
    required: true
  },
  machineId: {
    type: String,
    required: true
  },
  outcome: {
    type: String,
    enum: ['completed', 'failed', 'ambiguous'],
    required: true
  },
  recordedAt: {
    type: Date,
    required: true
  }
});

const endpointReprovisionSideSchema = new Schema({
  _id: false,
  machineId: {
    type: String,
    default: ''
  },
  jobId: {
    type: String,
    default: null
  },
  status: {
    type: String,
    enum: [
      'pending',
      'queued',
      'completed',
      'failed',
      'removed',
      'enqueue_failed',
      'enqueue_uncertain',
      'not_queued',
      'not_required'
    ],
    default: 'pending'
  },
  error: {
    type: String,
    default: ''
  },
  updatedAt: {
    type: Date,
    default: null
  },
  outcomeReceipt: {
    type: endpointReprovisionOutcomeReceiptSchema,
    default: null
  }
});

const endpointReprovisionSchema = new Schema({
  _id: false,
  operationId: {
    type: String,
    required: true
  },
  tunnelGeneration: {
    type: Number,
    default: 0
  },
  revision: {
    type: Number,
    default: null
  },
  action: {
    type: String,
    enum: ['reprovision', 'rollback'],
    required: true
  },
  state: {
    type: String,
    enum: [
      'preparing',
      'queued',
      'partial_queue_failed',
      'failed',
      'completed',
      'rollback_preparing',
      'rollback_queued',
      'rollback_failed',
      'rolled_back'
    ],
    required: true
  },
  previousUsePrivateEndpoints: {
    type: Boolean,
    required: true
  },
  targetUsePrivateEndpoints: {
    type: Boolean,
    required: true
  },
  requestedBy: {
    type: String,
    default: ''
  },
  startedAt: {
    type: Date,
    default: null
  },
  updatedAt: {
    type: Date,
    default: null
  },
  leaseExpiresAt: {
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
  deviceA: {
    type: endpointReprovisionSideSchema,
    default: null
  },
  deviceB: {
    type: endpointReprovisionSideSchema,
    default: null
  }
});

/**
 * Tunnels Database Schema
 */
const tunnelSchema = new Schema({
  // Organization
  org: {
    type: Schema.Types.ObjectId,
    ref: 'organizations',
    required: true
  },
  // Unique tunnel number. This number is used to generate the tunnel parameters
  num: {
    type: Number,
    default: 0
  },
  // Indicate if the tunnel is used or deleted
  isActive: {
    type: Boolean,
    default: false
  },
  // Monotonic non-keyed lifecycle generation incremented on deactivation and reactivation
  lifecycleGeneration: {
    type: Number,
    default: 0
  },
  // Monotonic per-tunnel dispatch revision allocated atomically on fenced outbox operations.
  // Never reset on deactivation, reactivation, or pre-outbox lock restoration.
  dispatchRevision: {
    type: Number,
    default: 0
  },
  encryptionMethod: {
    type: String,
    enum: ['none', 'psk', 'ikev2'],
    default: 'psk'
  },
  // device A participate in the tunnel
  deviceA: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'devices'
  },
  interfaceA: {
    type: mongoose.Schema.Types.ObjectId
  },
  // device B participate in the tunnel
  deviceB: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'devices'
  },
  interfaceB: {
    type: mongoose.Schema.Types.ObjectId
  },
  // Indicate if the tunnel is configured for deviceA
  deviceAconf: {
    type: Boolean,
    default: false
  },
  // Indicate if the tunnel is configured for deviceB
  deviceBconf: {
    type: Boolean,
    default: false
  },
  // Tunnel keys
  tunnelKeys: {
    type: tunnelKeysSchema,
    default: null
  },

  // The path label assigned to the tunnel
  pathlabel: {
    type: Schema.Types.ObjectId,
    ref: 'PathLabels'
  },
  // is modification in progress flag
  pendingTunnelModification: {
    type: Boolean,
    default: false
  },
  // Per-invocation ownership token for CAS lock release
  pendingTunnelModificationToken: {
    type: String,
    default: null
  },
  // Durable state machine for single-tunnel in-place endpoint reprovision/rollback
  endpointReprovision: {
    type: endpointReprovisionSchema,
    default: null
  },
  // Tunnel status
  status: {
    type: String,
    enum: ['', 'up', 'down'],
    default: ''
  },
  // The peer configuration for the tunnel
  peer: {
    type: Schema.Types.ObjectId,
    ref: 'peers',
    default: null
  },
  // Tunnel advanced options
  advancedOptions: {
    type: tunnelAdvancedOptionsSchema,
    default: null
  },
  notificationsSettings: {
    type: Map,
    of: notificationsSchema,
    validate: {
      validator: function (value) {
        // Check if all keys are valid event names
        const validEvents = [
          'Link/Tunnel round trip time',
          'Link/Tunnel default drop rate'
        ];
        const keys = Array.from(value.keys());
        return keys.every((key) => validEvents.includes(key));
      },
      message: 'Invalid event name in notificationsSettings'
    },
    default: {}
  },
  ...pendingSchema
}, {
  timestamps: true
});

// tunnel number per org must be unique
tunnelSchema.index({ num: 1, org: 1 }, { unique: true });
tunnelSchema.index({ org: 1 });

// Default exports
module.exports = mongoConns.getMainDB().model('tunnels', tunnelSchema);
