'use strict';

const { Schema } = require('mongoose');

// Fencing and observation only. Desired configuration lives in appDiversions.
const generation = { type: Number, min: 1, required: true, validate: Number.isSafeInteger };
const policy = new Schema({
  id: { type: String, required: true, match: /^[a-f\d]{24}$/i },
  revision: generation
}, { _id: false, strict: 'throw' });
const observed = new Schema({
  generation,
  policies: [policy],
  checkedAt: { type: Date, required: true }
}, { _id: false, strict: 'throw' });

const schema = new Schema({
  org: { type: Schema.Types.ObjectId, required: true },
  device: { type: Schema.Types.ObjectId, required: true },
  generation: { ...generation, min: 0, default: 0 },
  state: { type: String, enum: ['pending', 'applied', 'error'], default: 'pending' },
  errorCode: {
    type: String,
    enum: ['UNSUPPORTED', 'INVALID_CONFIG', 'APPLY_FAILED', 'TIMEOUT', 'MISMATCH', null],
    default: null
  },
  observed: { type: observed, default: null },
  lastVerified: { type: Schema.Types.Mixed, default: null },
  rolledBack: { type: Boolean, default: null }
}, { collection: 'appDiversionGenerations', timestamps: true, strict: 'throw', versionKey: false });

schema.index({ org: 1, device: 1 }, { unique: true });
module.exports = require('../mongoConns.js')().getMainDB().model('appDiversionGenerations', schema);
