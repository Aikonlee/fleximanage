'use strict';

const { parseAdvertisement } = require('./acceptedBuilds');
const { ERROR_CODES } = require('./reconcile');
const codes = Object.values(ERROR_CODES);

function plainObject (value) {
  return value !== null && typeof value === 'object' &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value));
}

function createAppDiversionDeviceSender ({ connections, timeoutMs = 10000 } = {}) {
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
      return parseAdvertisement({ appDiversion: reply.message.appDiversion });
    } catch (error) {
      return null;
    }
  }

  async function sendTask (machineId, name, payload) {
    if (name !== 'app-diversion.replace' && name !== 'app-diversion.read') {
      throw Object.assign(new Error('Unsupported app diversion task'), {
        errorCode: 'UNSUPPORTED'
      });
    }
    let reply;
    try {
      reply = await send(machineId, name, payload);
    } catch (error) {
      const errorCode = codes.includes(error?.errorCode)
        ? error.errorCode
        : 'APPLY_FAILED';
      throw Object.assign(new Error('App diversion task transport failed'), { errorCode });
    }
    if (![true, 1].includes(reply?.ok) || !plainObject(reply.message) ||
        reply.message.ok !== true) {
      const code = reply?.message?.errorCode;
      const errorCode = codes.includes(code) ? code : 'APPLY_FAILED';
      throw Object.assign(new Error('App diversion task failed'), { errorCode });
    }
    return reply.message;
  }

  return { fetchAdvertisement, sendTask };
}

function createAppDiversionReconcileRecorder ({ logger } = {}) {
  return function enqueue (name, payload) {
    const keys = ['orgId', 'deviceId', 'generation'];
    const validObject = plainObject(payload) && Reflect.ownKeys(payload).length === keys.length &&
      keys.every(key => Object.prototype.hasOwnProperty.call(payload, key));
    const primitives = validObject &&
      keys.every(key => typeof payload[key] === 'string' || typeof payload[key] === 'number');
    if (name !== 'app-diversion.reconcile' || !primitives ||
        !Number.isSafeInteger(payload.generation) || payload.generation <= 0) {
      throw Object.assign(new Error('Invalid app diversion reconcile job'), {
        code: 'INVALID_JOB'
      });
    }
    logger?.debug?.('App diversion reconcile intent recorded');
  };
}

module.exports = { createAppDiversionDeviceSender, createAppDiversionReconcileRecorder };
