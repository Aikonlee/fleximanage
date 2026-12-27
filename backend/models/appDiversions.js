'use strict';

const { isIPv4 } = require('net');
const { Schema } = require('mongoose');

Schema.ObjectId.get(v => v ? v.toString() : v);
const nested = fields => new Schema(fields, { _id: false, strict: 'throw' });
const required = type => ({ type, required: true });
const objectId = Schema.Types.ObjectId;
const port = () => ({ ...required(Number), min: 1, max: 65535, validate: Number.isInteger });

function canonical (value) {
  if (typeof value !== 'string') return false;
  const [ip, prefix, extra] = value.split('/');
  if (!isIPv4(ip) || extra !== undefined || !/^(0|[1-9]|[12]\d|3[0-2])$/.test(prefix)) {
    return false;
  }
  const address = ip.split('.').reduce((n, octet) => n * 256 + Number(octet), 0);
  return address % (2 ** (32 - Number(prefix))) === 0;
}

const subject = nested({
  kind: { ...required(String), enum: ['app'] },
  application: required(objectId),
  identifier: required(String)
});
const match = nested({
  source: { type: String, validate: canonical },
  destination: { type: String, validate: canonical },
  protocol: { ...required(String), enum: ['tcp', 'udp'] },
  ports: {
    ...required(nested({ from: port(), to: port() })),
    validate: range => range.from <= range.to
  },
  interfaceMark: { type: Number, min: 1, max: 4294967295, validate: Number.isInteger }
});
const egress = nested({
  kind: { ...required(String), enum: ['interface', 'tunnel', 'underlay'] },
  key: { type: String, maxlength: 128, match: /^[^\p{Cc}]+$/u },
  devId: String,
  tunnel: objectId,
  side: { type: String, enum: ['A', 'B'] }
});
const targets = { tunnel: ['tunnel', 'side'], interface: ['key', 'devId'], underlay: [] };
function validTarget (value) {
  const keys = targets[value.kind];
  return Array.isArray(keys) && keys.every(k => value[k]) &&
    Object.keys(value.toObject()).length === keys.length + 1;
}

const schema = new Schema({
  org: required(objectId),
  device: required(objectId),
  name: { ...required(String), trim: true, lowercase: true, match: /^[a-z][a-z0-9_-]{0,31}$/ },
  enabled: { ...required(Boolean), default: false },
  revision: { ...required(Number), default: 1, min: 1, validate: Number.isSafeInteger },
  subject: required(subject),
  match: { ...required(match), validate: m => Boolean(m.source || m.destination) },
  egress: { ...required(egress), validate: validTarget }
}, { collection: 'appDiversions', timestamps: true, strict: 'throw', versionKey: false });

schema.index({ org: 1, device: 1, name: 1 }, { unique: true });
schema.index({ org: 1, _id: 1 });
schema.index({ org: 1, device: 1, _id: 1 });

module.exports = require('../mongoConns.js')().getMainDB().model('appDiversions', schema);
