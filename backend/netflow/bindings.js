'use strict';

const fs = require('fs');
const { isIPv4 } = require('net');

function invalid () {
  throw Object.assign(new Error('Invalid NetFlow bindings'), { status: 400, code: 'BAD_REQUEST' });
}

// Read once synchronously before opening any sockets.
function loadBindings (filePath) {
  if (typeof filePath !== 'string' || !filePath) invalid();
  const raw = fs.readFileSync(filePath, 'utf8');
  let manifest;
  try {
    manifest = JSON.parse(raw);
  } catch (err) {
    invalid();
  }
  if (!Array.isArray(manifest)) invalid();
  const senders = new Map();
  const devices = new Map();
  const sources = new Set();
  const validId = id => typeof id === 'string' && /^[a-f\d]{24}$/i.test(id);
  const entries = manifest.map(entry => {
    if (!entry || Object.keys(entry).length !== 5) invalid();
    const { orgId, deviceId, sourceIp, collectorIp, collectorPort } = entry;
    const first = typeof sourceIp === 'string' && Number(sourceIp.split('.')[0]);
    if (!validId(orgId) || !validId(deviceId) || !isIPv4(sourceIp) ||
        !first || first >= 224 ||
        !require('../models/netflowSettings').isCollectorIp(collectorIp) ||
        !Number.isInteger(collectorPort) || collectorPort < 1 || collectorPort > 65535) invalid();
    const key = [collectorIp, collectorPort, sourceIp].join(':');
    const binding = { ...entry, orgId: orgId.toLowerCase(), deviceId: deviceId.toLowerCase() };
    if (devices.has(binding.deviceId) || senders.has(key) || sources.has(sourceIp)) invalid();
    sources.add(sourceIp);
    senders.set(key, binding);
    devices.set(binding.deviceId, binding);
    return binding;
  });
  return {
    entries,
    bySenderKey: (ip, port, source) => senders.get([ip, port, source].join(':')),
    byDevice (org, device) {
      const entry = devices.get(String(device).toLowerCase());
      if (entry?.orgId === String(org).toLowerCase()) return entry;
    }
  };
}

module.exports = { loadBindings };
