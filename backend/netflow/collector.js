'use strict';

function validateRetentionDays (days) {
  if (!Number.isInteger(days) || days < 1 || days > 30) {
    throw new RangeError('NETFLOW_RETENTION_DAYS must be an integer from 1 to 30');
  }
  return days;
}

function bindingIdentity ({ orgId, deviceId, collectorIp, collectorPort, sourceIp }) {
  return [orgId, deviceId, collectorIp, collectorPort, sourceIp].join(':');
}

class NetflowCollector {
  // resolveAccepted checks ownership, destination, applied revision and live lease.
  // It returns { version } on acceptance and false otherwise. Default to no accepted builds.
  constructor ({
    bindings, resolveAccepted = () => false, store, now = () => new Date(),
    retentionDays, logger = console, dgram
  } = {}) {
    this.bindings = bindings;
    this.resolveAccepted = resolveAccepted;
    this.store = store;
    this.now = now;
    this.retentionDays = retentionDays;
    this.logger = logger;
    this.dgram = dgram;
    this.sockets = [];
    this.templates = require('./decoder').createTemplateStore({ now });
  }

  retention () {
    this.retentionDays ??= require('../configs')().get('netflowRetentionDays', 'number');
    return validateRetentionDays(this.retentionDays);
  }

  reset (binding) {
    this.templates.reset(bindingIdentity(binding));
  }

  async handlePacket ({ buffer, collectorIp, collectorPort, sourceIp }) {
    const binding = this.bindings.bySenderKey(collectorIp, collectorPort, sourceIp);
    const drop = reason => ({ stored: 0, drops: [reason] });
    if (!binding) return drop('UNKNOWN_SENDER');
    const { orgId, deviceId } = binding;
    const bindingKey = bindingIdentity(binding);
    const receivedAt = this.now();
    const templates = this.templates;
    try {
      const accepted = await this.resolveAccepted(binding);
      const version = accepted === true ? binding.version : accepted?.version;
      if (!version || accepted.accepted === false || templates !== this.templates) {
        templates.reset(bindingKey);
        return drop('BINDING_NOT_ACCEPTED');
      }
      const { flows, drops } = require('./decoder').decodePacket({
        buffer, bindingKey, version, now: receivedAt, templates
      });
      if (!flows.length) return { stored: 0, drops };
      const expiresAt = new Date(+receivedAt + this.retention() * 86400000);
      const rows = flows.map(flow => ({
        ...flow, org: orgId, device: deviceId, receivedAt, expiresAt
      }));
      this.store ??= require('../models/netflowFlows');
      await this.store.insertMany(rows);
      return { stored: rows.length, drops };
    } catch (err) {
      this.logger.error('NetFlow batch failed');
      return drop('BATCH_FAILED');
    }
  }

  start () {
    this.starting ??= this.open().catch(err => {
      this.starting = null;
      throw err;
    });
    return this.starting;
  }

  async open () {
    this.retention();
    this.bindings ??= require('./bindings').loadBindings(
      require('../configs')().get('netflowBindingsFile')
    );
    const endpoints = new Set();
    try {
      for (const { collectorIp, collectorPort } of this.bindings.entries) {
        const key = collectorIp + ':' + collectorPort;
        if (endpoints.has(key)) continue;
        endpoints.add(key);
        const socket = (this.dgram || require('dgram')).createSocket('udp4');
        this.sockets.push(socket);
        socket.on('message', (buffer, rinfo) => {
          this.handlePacket({ buffer, collectorIp, collectorPort, sourceIp: rinfo.address })
            .catch(() => this.logger.error('NetFlow packet failed'));
        });
        socket.on('error', () => this.logger.error('NetFlow socket error'));
        await new Promise((resolve, reject) => {
          socket.once('error', reject);
          socket.bind(collectorPort, collectorIp, () => {
            socket.removeListener('error', reject);
            resolve();
          });
        });
      }
    } catch (err) {
      this.close();
      throw err;
    }
  }

  close () {
    this.templates = require('./decoder').createTemplateStore({ now: this.now });
    for (const socket of this.sockets.splice(0)) {
      try {
        socket.close();
      } catch (err) {
        if (err.code !== 'ERR_SOCKET_DGRAM_NOT_RUNNING') throw err;
      }
    }
  }

  async stop () {
    if (!this.starting) return;
    await this.starting.catch(() => {});
    this.starting = null;
    this.close();
  }
}

module.exports = { NetflowCollector, validateRetentionDays };
