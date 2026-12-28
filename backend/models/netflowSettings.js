// flexiWAN SD-WAN software - flexiEdge, flexiManage.
// For more information go to https://flexiwan.com
// Copyright (C) 2026  flexiWAN Ltd.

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

const { isIPv4 } = require('net');
const { Schema } = require('mongoose');

Schema.ObjectId.get(v => v ? v.toString() : v);

function isCollectorIp (ip) {
  if (typeof ip !== 'string' || !isIPv4(ip)) return false;
  const first = Number(ip.split('.')[0]);
  return first > 0 && first !== 127 && first < 224;
}

const snapshot = new Schema({
  revision: { type: Number, required: true, min: 1, validate: Number.isSafeInteger },
  enabled: { type: Boolean, required: true },
  collectorIp: { type: String, validate: ip => ip === null || isCollectorIp(ip) },
  collectorPort: {
    type: Number, min: 1, max: 65535, validate: port => port === null || Number.isSafeInteger(port)
  },
  version: { type: Number, enum: [5, 9, 10, null] },
  leaseUntil: Date
}, { _id: false, strict: true });

const schema = new Schema({
  dispatched: { type: snapshot, default: null },
  observed: { type: snapshot, default: null },
  org: { type: Schema.Types.ObjectId, ref: 'organizations', required: true },
  device: { type: Schema.Types.ObjectId, ref: 'devices', required: true },
  enabled: { type: Boolean, required: true, default: false },
  collectorIp: { type: String, required: true, validate: isCollectorIp },
  collectorPort: {
    type: Number, required: true, default: 2055, min: 1, max: 65535, validate: Number.isSafeInteger
  },
  version: { type: Number, required: true, default: 9, enum: [5, 9, 10] },
  revision: { type: Number, required: true, default: 1, min: 1, validate: Number.isSafeInteger },
  state: {
    type: String,
    required: true,
    default: 'pending',
    enum: ['pending', 'applied', 'error']
  },
  appliedRevision: {
    type: Number, required: true, default: 0, min: 0, validate: Number.isSafeInteger
  },
  checkedAt: Date,
  leaseUntil: Date,
  errorCode: String
}, { timestamps: true, collection: 'netflowSettings' });

schema.index({ org: 1, device: 1 }, { unique: true });
schema.statics.isCollectorIp = isCollectorIp;

module.exports = require('../mongoConns.js')().getMainDB().model('netflowSettings', schema);
