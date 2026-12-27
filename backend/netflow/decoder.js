'use strict';

function createTemplateStore ({ now = Date.now, ttlMs = 600000, maxTemplates = 4096 } = {}) {
  const cache = new Map();
  function lookup (key, time = now()) {
    const id = JSON.stringify(key);
    const entry = cache.get(id);
    if (!entry) return { reason: 'UNKNOWN_TEMPLATE' };
    if (+time >= entry.expires) {
      cache.delete(id);
      return { reason: 'TEMPLATE_EXPIRED' };
    }
    return entry;
  }
  return {
    lookup,
    get: (key, time) => lookup(key, time).value,
    learn (key, value, time = now()) {
      const id = JSON.stringify(key);
      cache.delete(id);
      if (cache.size >= maxTemplates) cache.delete(cache.keys().next().value);
      cache.set(id, {
        binding: Array.isArray(key) ? key[0] : key, value, expires: +time + ttlMs
      });
    },
    reset (bindingKey) {
      for (const [id, entry] of cache) {
        if (entry.binding === bindingKey) cache.delete(id);
      }
    }
  };
}

const ip = (buf, offset) => buf.subarray(offset, offset + 4).join('.');
const empty = buf => buf.every(byte => byte === 0);

function decodeV5 (buffer, flows, drops) {
  const count = buffer.readUInt16BE(2);
  if (!count || count > 30 || buffer.length > 24 + count * 48) {
    return drops.push('BAD_COUNT');
  }
  for (let i = 0; i < count; i++) {
    const rec = buffer.subarray(24 + i * 48, 72 + i * 48);
    if (rec.length !== 48) return drops.push('SHORT');
    if (empty(rec)) {
      drops.push('MALFORMED_RECORD');
      continue;
    }
    flows.push({
      version: 5,
      srcIp: ip(rec, 0),
      dstIp: ip(rec, 4),
      srcPort: rec.readUInt16BE(32),
      dstPort: rec.readUInt16BE(34),
      protocol: rec[38],
      bytes: String(rec.readUInt32BE(20)),
      packets: String(rec.readUInt32BE(16))
    });
  }
}

const names = {
  1: 'bytes',
  2: 'packets',
  4: 'protocol',
  7: 'srcPort',
  8: 'srcIp',
  11: 'dstPort',
  12: 'dstIp'
};
const widths = { 4: 1, 7: 2, 8: 4, 11: 2, 12: 4 };

function readTemplates (buf, ipfix, options) {
  const result = [];
  let pos = 0;
  while (pos < buf.length) {
    if (result.length && buf.length - pos <= 3 && empty(buf.subarray(pos))) break;
    if (buf.length - pos < (options ? 6 : 4)) return;
    const id = buf.readUInt16BE(pos);
    let count = buf.readUInt16BE(pos + 2);
    pos += 4;
    if (options) {
      const extra = buf.readUInt16BE(pos);
      pos += 2;
      if (ipfix) {
        if (!extra || extra > count) return;
      } else {
        if (count % 4 || extra % 4) return;
        count = (count + extra) / 4;
      }
    }
    if (id < 256 || !count || count * 4 > buf.length - pos) return;
    const fields = [];
    const seen = new Set();
    let unsupported = false;
    for (let i = 0; i < count; i++) {
      if (buf.length - pos < 4) return;
      let type = buf.readUInt16BE(pos);
      const length = buf.readUInt16BE(pos + 2);
      pos += 4;
      if (!length) return;
      if (ipfix && (type & 0x8000)) {
        type &= 0x7fff;
        pos += 4;
        if (pos > buf.length) return;
        if (!names[type]) unsupported = true;
      }
      const variable = ipfix && length === 65535;
      if (variable || type === 27 || type === 28) unsupported = true;
      if (names[type]) {
        if (seen.has(type) || (type <= 2 ? ![4, 8].includes(length) : widths[type] !== length)) {
          unsupported = true;
        }
        seen.add(type);
      }
      fields.push({ type, length, variable });
    }
    result.push({ id, fields, options, unsupported: unsupported || seen.size !== 7 });
  }
  return result;
}

function decodeData (buf, template, version, flows, drops) {
  if (template.options) return;
  let pos = 0;
  while (pos < buf.length) {
    if (buf.length - pos <= 3 && empty(buf.subarray(pos))) break;
    const start = pos;
    const flow = { version };
    for (const field of template.fields) {
      const { type, variable } = field;
      let length = field.length;
      if (variable) {
        if (pos >= buf.length) return drops.push('SHORT');
        length = buf[pos++];
        if (length === 255) {
          if (pos + 2 > buf.length) return drops.push('SHORT');
          length = buf.readUInt16BE(pos);
          pos += 2;
        }
      }
      if (pos + length > buf.length) return drops.push('SHORT');
      if (!template.unsupported && names[type]) {
        let value;
        if (type === 8 || type === 12) value = ip(buf, pos);
        else if (type <= 2) {
          value = String(length === 8 ? buf.readBigUInt64BE(pos) : buf.readUInt32BE(pos));
        } else value = buf.readUIntBE(pos, length);
        flow[names[type]] = value;
      }
      pos += length;
    }
    if (empty(buf.subarray(start, pos))) continue;
    if (template.unsupported) drops.push('UNSUPPORTED_FIELD');
    else flows.push(flow);
  }
}

function decodePacket ({ buffer, bindingKey, version, now, templates = createTemplateStore() }) {
  const flows = [];
  const drops = [];
  const drop = reason => ({ flows, drops: [...drops, reason] });
  if (!Buffer.isBuffer(buffer) || buffer.length < 2) return drop('SHORT');
  if (![5, 9, 10].includes(version) || buffer.readUInt16BE(0) !== version) {
    return drop('BAD_VERSION');
  }
  const ipfix = version === 10;
  let pos = ipfix ? 16 : version === 9 ? 20 : 24;
  if (buffer.length < pos) return drop('SHORT');
  if (version === 5) {
    decodeV5(buffer, flows, drops);
    return { flows, drops };
  }
  const size = buffer.readUInt16BE(2);
  if (ipfix ? size !== buffer.length : !size) return drop('BAD_HEADER');
  if (pos === buffer.length) return drop('SHORT');
  const domain = buffer.readUInt32BE(pos - 4);
  const key = id => [bindingKey, version, domain, id];
  const templateId = ipfix ? 2 : 0;
  while (pos < buffer.length) {
    if (buffer.length - pos < 4) return drop('SHORT');
    const id = buffer.readUInt16BE(pos);
    const length = buffer.readUInt16BE(pos + 2);
    if (length <= 4 || pos + length > buffer.length) return drop('MALFORMED_SET');
    const body = buffer.subarray(pos + 4, pos + length);
    pos += length;
    if (id === templateId || id === templateId + 1) {
      const records = readTemplates(body, ipfix, id !== templateId);
      if (!records) return drop('MALFORMED_TEMPLATE');
      for (const record of records) templates.learn(key(record.id), record, now);
    } else if (id >= 256) {
      const { value, reason } = templates.lookup(key(id), now);
      if (reason) drops.push(reason);
      else decodeData(body, value, version, flows, drops);
    } else drops.push('UNSUPPORTED_SET');
  }
  return { flows, drops };
}

module.exports = { createTemplateStore, decodePacket };
