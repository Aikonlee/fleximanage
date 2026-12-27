const { Schema } = require('mongoose');

Schema.ObjectId.get(v => v ? v.toString() : v);

const lease = new Schema({
  owner: { type: String, required: true },
  fence: { type: Number, required: true, min: 1, validate: Number.isSafeInteger },
  expiresAt: { type: Date, required: true }
}, { _id: false });

const schema = new Schema({
  org: { type: Schema.Types.ObjectId, ref: 'organizations', required: true, unique: true },
  checkpoint: {
    type: Number,
    default: null,
    validate: n => n === null || (Number.isSafeInteger(n) && n >= 0 && n % 300 === 0)
  },
  lease
}, { timestamps: true, collection: 'networkAnalyticsCheckpoints' });

schema.statics.LEASE_MS = 60000;
module.exports = require('../../mongoConns.js')().getAnalyticsDB()
  .model('networkAnalyticsCheckpoints', schema);
