'use strict';

const { isIPv4 } = require('net');
const { Schema } = require('mongoose');

Schema.ObjectId.get(v => v ? v.toString() : v);
const nested = fields => new Schema(fields, { _id: false, strict: 'throw' });
const required = type => ({ type, required: true });
const integer = n => typeof n === 'number' && Number.isInteger(n);
const normalize = key => typeof key === 'string' ? key.replace(/\./g, ':') : key;
const keyType = {
  ...required(String),
  set: normalize,
  validate: key => Buffer.byteLength(key) <= 128 && !/\p{Cc}/u.test(key)
};

function canonical (value) {
  const [ip, prefix, extra] = value.split('/');
  if (!isIPv4(ip) || extra !== undefined || !/^([1-9]|[12]\d|3[0-2])$/.test(prefix)) {
    return false;
  }
  const address = ip.split('.').reduce((n, octet) => n * 256 + Number(octet), 0);
  return address % (2 ** (32 - Number(prefix))) === 0;
}

const cidr = { ...required(String), validate: canonical };
const route = nested({
  destination: cidr,
  gateway: { ...required(String), validate: ip => isIPv4(ip) && ip !== '0.0.0.0' },
  interface: keyType,
  metric: { ...required(Number), min: 0, max: 65535, validate: integer }
});
const leak = nested({ to: required(Schema.Types.ObjectId), prefix: cidr });
const array = type => ({ type: [type], default: [], required: true, castNonArrays: false });
// Tunnel and policy reservation gates land in a later package.
const reserved = {
  ...array(Schema.Types.Mixed),
  validate: { validator: v => v.length === 0, message: '{PATH} must remain empty' }
};

const schema = new Schema({
  org: required(Schema.Types.ObjectId),
  device: required(Schema.Types.ObjectId),
  name: {
    ...required(String),
    trim: true,
    lowercase: true,
    match: /^[a-z][a-z0-9_-]{0,31}$/,
    validate: name => !['global', 'default'].includes(name)
  },
  description: { type: String, maxlength: 256, default: '' },
  vrfId: { ...required(Number), min: 1000, max: 65535, validate: integer },
  interfaces: array(keyType),
  subInterfaces: array(keyType),
  routes: array(route),
  exports: array(leak),
  tunnels: reserved,
  policies: reserved,
  revision: { ...required(Number), default: 1, min: 1, validate: Number.isSafeInteger }
}, { collection: 'vrfs', timestamps: true, strict: 'throw', versionKey: false });

schema.pre('validate', function () {
  const bound = new Set();
  for (const field of ['interfaces', 'subInterfaces']) {
    for (const key of this[field] || []) {
      if (bound.has(key)) this.invalidate(field, 'Duplicate interface');
      bound.add(key);
    }
  }
  const destinations = new Set();
  for (const entry of this.routes || []) {
    if (!entry || !bound.has(entry.interface)) return this.invalidate('routes', 'Unbound egress');
    if (destinations.has(entry.destination)) this.invalidate('routes', 'Duplicate destination');
    destinations.add(entry.destination);
  }
  const pairs = new Set();
  for (const entry of this.exports || []) {
    if (!entry) return this.invalidate('exports', 'Missing export');
    const pair = entry.to + '/' + entry.prefix;
    if (pairs.has(pair)) this.invalidate('exports', 'Duplicate export');
    pairs.add(pair);
  }
});

schema.index({ org: 1, device: 1, name: 1 }, { unique: true });
schema.index({ org: 1, device: 1, vrfId: 1 }, { unique: true });
schema.index({ org: 1, _id: 1 });
schema.index({ org: 1, device: 1, _id: 1 });

schema.statics.normalizeKey = normalize;
module.exports = require('../mongoConns.js')().getMainDB().model('vrfs', schema);
