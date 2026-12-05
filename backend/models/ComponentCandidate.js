'use strict';

const mongoose = require('mongoose');
const { Schema } = mongoose;
const mainDB = require('../mongoConns.js')().getMainDB();

const targetSchema = new Schema({
  deviceUuid: { type: String, required: true },
  scheduledAt: { type: Date, required: true }
}, { _id: false });

const leaseSchema = new Schema({
  id: { type: String, required: true },
  deviceUuid: { type: String, required: true },
  acquiredAt: { type: Date, required: true },
  expiresAt: { type: Date, required: true }
}, { _id: false });

const auditSchema = new Schema({
  action: {
    type: String,
    enum: ['registered', 'scheduled', 'paused', 'resumed', 'leased', 'released'],
    required: true
  },
  actor: { type: String, required: true },
  at: { type: Date, required: true },
  deviceUuid: String,
  scheduledAt: Date,
  leaseId: String
}, { _id: false });

const componentCandidateSchema = new Schema({
  // A single rollout slot keeps lease acquisition atomic across all devices.
  _id: { type: String, enum: ['component-candidate'], required: true },
  packageName: { type: String, required: true, immutable: true },
  version: { type: String, required: true, immutable: true },
  sha256: { type: String, required: true, immutable: true, match: /^[a-f0-9]{64}$/ },
  debUrl: {
    type: String,
    required: true,
    immutable: true,
    match: /^https:\/\/deb\.opensource-opennetworking\.org\/current\/.+\.deb$/
  },
  allowedDeviceUuids: { type: [String], required: true, immutable: true },
  targets: { type: [targetSchema], default: [] },
  status: { type: String, enum: ['paused', 'active'], required: true, default: 'paused' },
  lease: { type: leaseSchema, default: null },
  revision: { type: Number, required: true, default: 0 },
  audit: { type: [auditSchema], required: true }
}, { collection: 'componentCandidates', versionKey: false });

module.exports = mainDB.models.ComponentCandidate ||
    mainDB.model('ComponentCandidate', componentCandidateSchema);
