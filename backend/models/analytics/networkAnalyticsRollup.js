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

const { Schema } = require('mongoose');

Schema.ObjectId.get(v => v ? v.toString() : v);

const RETENTION_SECONDS = { 300: 8 * 86400, 3600: 35 * 86400 };
const METRICS_BY_SCOPE = {
  org: ['rx_bps', 'tx_bps', 'rx_pps', 'tx_pps'],
  device: ['rx_bps', 'tx_bps', 'rx_pps', 'tx_pps'],
  interface: ['rx_bps', 'tx_bps', 'rx_pps', 'tx_pps'],
  tunnel: ['rx_bps', 'tx_bps', 'rx_pps', 'tx_pps', 'rtt', 'drop_rate'],
  health: ['cpu', 'mem', 'disk', 'temp'],
  application: ['reported']
};
const SCOPES = Object.keys(METRICS_BY_SCOPE);
const METRICS = [...new Set(Object.values(METRICS_BY_SCOPE).flat())];

function expiresAtFor (interval, start) {
  const retention = RETENTION_SECONDS[interval];
  if (!retention || !Number.isSafeInteger(start) || start < 0) {
    throw new RangeError('Invalid interval or bucket start');
  }
  return new Date((start + interval + retention) * 1000);
}

function validSubject (scope, subject) {
  if (typeof subject !== 'string') return false;
  if (['org', 'device', 'health'].includes(scope)) return subject === '';
  return Buffer.byteLength(subject, 'utf8') >= 1 && Buffer.byteLength(subject, 'utf8') <= 128 &&
    [...subject].every(char => {
      const code = char.codePointAt(0);
      return code >= 32 && code !== 127;
    });
}

const schema = new Schema({
  org: { type: Schema.Types.ObjectId, ref: 'organizations', required: true },
  scope: { type: String, enum: SCOPES, required: true },
  device: {
    type: Schema.Types.ObjectId,
    ref: 'devices',
    required: function () { return this.scope !== 'org'; },
    default: function () { return this.scope === 'org' ? null : undefined; },
    validate: {
      validator: function (value) {
        return this.scope === 'org' ? value === null : value != null;
      },
      message: 'device does not match scope'
    }
  },
  subject: {
    type: String,
    required: true,
    default: '',
    validate: {
      validator: function (value) { return validSubject(this.scope, value); },
      message: 'subject does not match scope'
    }
  },
  metric: {
    type: String,
    enum: METRICS,
    required: true,
    validate: {
      validator: function (value) {
        return Boolean(METRICS_BY_SCOPE[this.scope]?.includes(value));
      },
      message: 'metric does not match scope'
    }
  },
  interval: { type: Number, enum: [300, 3600], required: true },
  start: { type: Number, required: true, min: 0, validate: Number.isSafeInteger },
  sum: { type: Number, required: true, validate: Number.isFinite },
  count: { type: Number, required: true, min: 1, validate: Number.isSafeInteger },
  min: { type: Number, required: true, validate: Number.isFinite },
  max: { type: Number, required: true, validate: Number.isFinite },
  updatedAt: { type: Date, required: true },
  expiresAt: {
    type: Date,
    required: true,
    validate: {
      validator: function (value) {
        if (!(value instanceof Date) || !Number.isFinite(value.getTime())) return false;
        try {
          return value.getTime() === expiresAtFor(this.interval, this.start).getTime();
        } catch (error) {
          if (error instanceof RangeError) return false;
          throw error;
        }
      },
      message: 'expiresAt must match the bucket end plus retention'
    }
  }
}, { timestamps: true, collection: 'networkAnalyticsRollups' });
schema.path('subject').checkRequired = value => typeof value === 'string';

schema.index({
  org: 1, scope: 1, device: 1, subject: 1, metric: 1, interval: 1, start: 1
}, { unique: true });
schema.index({ org: 1, interval: 1, start: 1 });
schema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
schema.statics.RETENTION_SECONDS = RETENTION_SECONDS;
schema.statics.METRICS_BY_SCOPE = METRICS_BY_SCOPE;
schema.statics.expiresAtFor = expiresAtFor;

module.exports = require('../../mongoConns.js')().getAnalyticsDB()
  .model('networkAnalyticsRollups', schema);
