'use strict';

const { parseAdvertisement } = require('./acceptedBuilds');

const { ERROR_CODES } = require('./reconcile');
const codes = Object.values(ERROR_CODES);

function plainObject (value) {
  return value !== null && typeof value === 'object' &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value));
}

function createVrfDeviceSender ({ connections, timeoutMs = 10000 } = {}) {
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
      if (![true, 1].includes(reply?.ok) || !plainObject(reply.message)) return null;
      return parseAdvertisement({ vrf: reply.message.vrf });
    } catch (error) {
      return null;
    }
  }

  async function sendTask (machineId, name, payload) {
    if (name !== 'vrf.replace' && name !== 'vrf.read') {
      throw Object.assign(new Error('Unsupported VRF task'), { errorCode: 'UNSUPPORTED' });
    }
    let reply;
    try {
      reply = await send(machineId, name, payload);
    } catch (error) {
      const errorCode = codes.includes(error?.errorCode)
        ? error.errorCode
        : 'APPLY_FAILED';
      throw Object.assign(new Error('VRF task transport failed'), { errorCode });
    }
    if (![true, 1].includes(reply?.ok) || !plainObject(reply.message) ||
        reply.message.ok !== true) {
      const code = reply?.message?.errorCode;
      const errorCode = codes.includes(code) ? code : 'APPLY_FAILED';
      throw Object.assign(new Error('VRF task failed'), { errorCode });
    }
    return reply.message;
  }

  return { fetchAdvertisement, sendTask };
}

function createVrfReconcileRecorder ({ logger } = {}) {
  // vrfGenerations already stores the intent. Dispatch directly without a Kue job.
  return function enqueue (name, payload) {
    const keys = ['orgId', 'deviceId', 'generation'];
    const validObject = plainObject(payload) && Reflect.ownKeys(payload).length === keys.length &&
      keys.every(key => Object.prototype.hasOwnProperty.call(payload, key));
    const primitives = validObject &&
      keys.every(key => typeof payload[key] === 'string' || typeof payload[key] === 'number');
    if (name !== 'vrf.reconcile' || !primitives ||
        !Number.isSafeInteger(payload.generation) || payload.generation <= 0) {
      throw Object.assign(new Error('Invalid VRF reconcile job'), { code: 'INVALID_JOB' });
    }
    logger?.debug?.('VRF reconcile intent recorded');
  };
}

module.exports = { createVrfDeviceSender, createVrfReconcileRecorder };
