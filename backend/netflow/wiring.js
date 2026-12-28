'use strict';

const { parseAdvertisement } = require('./acceptedBuilds');

const ERROR_CODES = Object.freeze([
  'UNSUPPORTED', 'INVALID_CONFIG', 'APPLY_FAILED', 'TIMEOUT', 'MISMATCH'
]);

function createNetflowDeviceSender ({ connections, timeoutMs = 10000 } = {}) {
  if (!connections || typeof connections.deviceSendMessage !== 'function') {
    throw new TypeError('connections.deviceSendMessage is required');
  }

  async function send (machineId, name, payload) {
    return connections.deviceSendMessage(null, machineId, {
      entity: 'agent', message: name, params: payload
    }, timeoutMs);
  }

  async function fetchAdvertisement (machineId) {
    if (typeof machineId !== 'string' || machineId.length === 0) return null;
    try {
      const reply = await send(machineId, 'get-device-info', {});
      if (![true, 1].includes(reply?.ok) || !reply.message ||
          typeof reply.message !== 'object' || Array.isArray(reply.message)) return null;
      return parseAdvertisement({ netflow: reply.message.netflow });
    } catch (error) {
      return null;
    }
  }

  async function sendTask (machineId, name, payload) {
    if (name !== 'netflow.configure' && name !== 'netflow.read') {
      throw Object.assign(new Error('Unsupported NetFlow task'), { errorCode: 'UNSUPPORTED' });
    }
    let reply;
    try {
      reply = await send(machineId, name, payload);
    } catch (error) {
      const errorCode = ERROR_CODES.includes(error?.errorCode)
        ? error.errorCode
        : 'APPLY_FAILED';
      throw Object.assign(new Error('NetFlow task transport failed'), { errorCode });
    }
    if (![true, 1].includes(reply?.ok) || !reply.message ||
        typeof reply.message !== 'object' || Array.isArray(reply.message) ||
        reply.message.ok !== true) {
      const code = reply?.message?.errorCode;
      const errorCode = ERROR_CODES.includes(code) ? code : 'APPLY_FAILED';
      throw Object.assign(new Error('NetFlow task failed'), { errorCode });
    }
    return reply.message;
  }

  return { fetchAdvertisement, sendTask };
}

function createNetflowReconcileRecorder ({ logger } = {}) {
  // The intent is durable in netflowSettings; a Kue device job would break sync bookkeeping
  // and a task-bearing job would send netflow.configure twice.
  // The scheduler overlap guard and reconciler's {_id, revision} CAS serialize dispatch.
  return function enqueue (name, payload) {
    const keys = ['orgId', 'deviceId', 'revision'];
    const validObject = payload !== null && typeof payload === 'object' &&
      !Array.isArray(payload) && Reflect.ownKeys(payload).length === keys.length &&
      keys.every(key => Object.prototype.hasOwnProperty.call(payload, key));
    const primitives = validObject &&
      keys.every(key => typeof payload[key] === 'string' || typeof payload[key] === 'number');
    if (name !== 'netflow.reconcile' || !primitives ||
        !Number.isSafeInteger(payload.revision) || payload.revision <= 0) {
      throw Object.assign(new Error('Invalid NetFlow reconcile job'), { code: 'INVALID_JOB' });
    }
    logger?.debug?.('NetFlow reconcile intent recorded');
  };
}

module.exports = { createNetflowDeviceSender, createNetflowReconcileRecorder };
