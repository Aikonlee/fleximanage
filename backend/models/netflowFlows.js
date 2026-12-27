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

function isCanonicalIpv4 (value) {
  return typeof value === 'string' && isIPv4(value);
}

function isUnsigned64 (value) {
  return typeof value === 'string' && /^(0|[1-9]\d{0,19})$/.test(value) &&
    (value.length < 20 || value <= '18446744073709551615');
}

const integer = max => ({ type: Number, required: true, min: 0, max, validate: Number.isInteger });
const schema = new Schema({
  org: { type: Schema.Types.ObjectId, ref: 'organizations', required: true },
  device: { type: Schema.Types.ObjectId, ref: 'devices', required: true },
  version: { type: Number, required: true, enum: [5, 9, 10] },
  srcIp: { type: String, required: true, validate: isCanonicalIpv4 },
  dstIp: { type: String, required: true, validate: isCanonicalIpv4 },
  srcPort: integer(65535),
  dstPort: integer(65535),
  protocol: integer(255),
  bytes: { type: String, cast: false, required: true, validate: isUnsigned64 },
  packets: { type: String, cast: false, required: true, validate: isUnsigned64 },
  receivedAt: { type: Date, required: true },
  expiresAt: { type: Date, required: true }
}, { timestamps: true, collection: 'netflowFlows' });

schema.index({ org: 1, device: 1, receivedAt: -1, _id: -1 });
schema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
schema.statics.isCanonicalIpv4 = isCanonicalIpv4;
schema.statics.isUnsigned64 = isUnsigned64;

module.exports = require('../mongoConns.js')().getMainDB().model('netflowFlows', schema);
