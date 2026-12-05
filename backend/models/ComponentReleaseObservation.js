'use strict';

const { Schema } = require('mongoose');
const mainDB = require('../mongoConns.js')().getMainDB();

const discoverySchema = new Schema({
  event: { type: String, enum: ['discovered'], required: true },
  at: { type: Date, required: true }
}, { _id: false });

const observationSchema = new Schema({
  // MongoDB's unique _id index protects the exact package/version/hash tuple.
  _id: { type: String, required: true },
  package: { type: String, required: true },
  device_release: { type: String, required: true },
  component_version: { type: String, required: true },
  architecture: { type: String, required: true },
  sha256: { type: String, required: true },
  filename: { type: String, required: true },
  debUrl: { type: String, required: true },
  signing_fingerprint: { type: String, required: true },
  verifiedAt: { type: Date, required: true },
  status: { type: String, enum: ['paused'], required: true },
  audit: { type: discoverySchema, required: true }
}, { strict: 'throw', versionKey: false });

module.exports = mainDB.model('ComponentReleaseObservation', observationSchema);
