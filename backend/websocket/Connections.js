// flexiWAN SD-WAN software - flexiEdge, flexiManage.
// For more information go to https://flexiwan.com
// Copyright (C) 2019  flexiWAN Ltd.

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

const configs = require('../configs')();
const Joi = require('joi');
const Devices = require('./Devices');
const modifyDeviceDispatcher = require('../deviceLogic/modifyDevice');
const DeviceEvents = require('../deviceLogic/events');
const { applyInterfaceInventory } = require('../deviceLogic/interfaceInventory');
const createError = require('http-errors');
const orgModel = require('../models/organizations');
const { devices } = require('../models/devices');
const Accounts = require('../models/accounts');
const tunnelsModel = require('../models/tunnels');
const logger = require('../logging/logging')({ module: module.filename, type: 'websocket' });
const notificationsMgr = require('../notifications/notifications')();
const { verifyAgentVersion, isSemVer, isVppVersion, getMajorVersion } = require('../versioning');
const { getRenewBeforeExpireTime, queueCreateIKEv2Jobs } = require('../deviceLogic/IKEv2');
const { TypedError, ErrorTypes } = require('../utils/errors');
const { reconfigErrorsLimiter } = require('../limiters/reconfigErrors');
const getRandom = require('../utils/random-key');
const { getCpuInfo } = require('../utils/deviceUtils');
const jobService = require('../services/JobsService');
const deviceQueues = require('../utils/deviceQueue')(
  configs.get('kuePrefix'),
  configs.get('redisUrl')
);
const { createClient } = require('redis');
const { getRedisAuthUrl } = require('../utils/httpUtils');
const zlib = require('zlib');

const uuid = require('uuid');
const httpsPort = configs.get('httpsPort');
const hostname = require('os').hostname();
const hostId = `${hostname}:${httpsPort}:${uuid.v4()}`;

// devices info channel name, devices will publish statuses to this common channel
const devInfoChannelName = configs.get('devInfoChannelName') ?? 'fw-dev-info';

// devices channel prefix, will be used for unique channel name of every device
// web-socket requests will be published on this channel
const deviceChannelPrefix = configs.get('deviceChannelPrefix') ?? 'fw-dev';

// host channel prefix, will be used for unique channel name of every host
const hostChannelPrefix = configs.get('hostChannelPrefix') ?? 'fw-host';
// web-socket responses will be published on this channel
const hostChannelName = `${hostChannelPrefix}:${hostId}`;

// unique sequence key with expiration time will be set for every socket message
// to store the hostId which will proceed the response
const sequencePrefix = configs.get('sequencePrefix') ?? 'fw-seq';
const sequenceExpireTime = configs.get('sequenceExpireTime') ?? 300; // seconds

// unique device key, will be set on connect and updated on web-socket pong response
// the device will be considered as disconnected on expiration of this key
const connectDevicePrefix = configs.get('connectDevicePrefix') ?? 'fw-conn';
const connectExpireTime = configs.get('connectExpireTime') ?? 300; // seconds

/**
 * Parse a device response and apply the machine-id binding check.
 * Invalid JSON is reported without throwing. A response is ignored when the
 * queue entry is bound to a different machine. A missing sender id is not a
 * mismatch, so cross-server forwards that only carry the original payload
 * still resolve.
 * @param  {string} message raw device payload
 * @param  {string|null} machineId sender machine id when known
 * @param  {string|null} boundMachineId machine id stored with the queue entry
 * @return {Object}
 */
function classifyDeviceResponse (message, machineId, boundMachineId) {
  let parsed;
  try {
    parsed = JSON.parse(message);
  } catch (error) {
    return { status: 'invalid-json', error };
  }
  if (boundMachineId != null && machineId != null && boundMachineId !== machineId) {
    return { status: 'ignored', parsed };
  }
  return { status: 'accepted', parsed };
}

/**
 * Choose the machine id for the device-token lookup.
 * The URL id is always the lookup key. Reject only when the token payload
 * contains a machine_id claim that names a different device. A token with no
 * claim is left to the database, which requires both machineId and deviceToken.
 * @param  {string} urlMachineId machine id from the connection path
 * @param  {string|null} machineIdFromToken decoded machine_id claim, if any
 * @return {Object}
 */
function resolveUpgradeMachineId (urlMachineId, machineIdFromToken) {
  if (machineIdFromToken && urlMachineId !== machineIdFromToken) {
    return {
      ok: false,
      status: 401,
      message: 'Unauthorized: Device ID mismatch'
    };
  }
  return { ok: true, machineId: urlMachineId };
}

class Connections {
  constructor () {
    this.createConnection = this.createConnection.bind(this);
    this.closeConnection = this.closeConnection.bind(this);
    this.verifyDevice = this.verifyDevice.bind(this);
    this.deviceDisconnect = this.deviceDisconnect.bind(this);
    this.deviceSendMessage = this.deviceSendMessage.bind(this);
    this.deviceSendMessage.supportsBeforeSocketSend = true;
    this.isConnected = this.isConnected.bind(this);
    this.getAllDevices = this.getAllDevices.bind(this);
    this.registerConnectCallback = this.registerConnectCallback.bind(this);
    this.unregisterConnectCallback = this.unregisterConnectCallback.bind(this);
    this.registerCloseCallback = this.registerCloseCallback.bind(this);
    this.unregisterCloseCallback = this.unregisterCloseCallback.bind(this);
    this.callRegisteredCallbacks = this.callRegisteredCallbacks.bind(this);
    this.sendDeviceInfoMsg = this.sendDeviceInfoMsg.bind(this);
    this.pingCheck = this.pingCheck.bind(this);
    this.isSocketAlive = this.isSocketAlive.bind(this);
    this.registerStatusCallback = this.registerStatusCallback.bind(this);
    this.publishStatus = this.publishStatus.bind(this);
    this.processChannelMessage = this.processChannelMessage.bind(this);
    this.processDeviceMessage = this.processDeviceMessage.bind(this);
    this.triggerAlertWhenNeeded = this.triggerAlertWhenNeeded.bind(this);
    this.msgSeq = 0;
    this.msgQueue = {};
    this.connectCallbacks = {}; // Callback functions to be called on connect
    this.closeCallbacks = {}; // Callback functions to be called on close

    const { redisAuth, redisUrlNoAuth } = getRedisAuthUrl(configs.get('redisUrl'));
    this.redisClient = createClient({ url: redisUrlNoAuth });
    if (redisAuth) this.redisClient.auth(redisAuth);
    this.subscriber = this.redisClient.duplicate();

    // start listening on common device-info channel
    this.subscriber.subscribe(devInfoChannelName);

    // start listening on unique host channel
    this.subscriber.subscribe(hostChannelName);

    this.subscriber.on('message', this.processChannelMessage);

    this.subscriber.on('error',
      err => logger.error('Redis Subscription Error', { params: { message: err.message } })
    );

    this.redisClient.on('error',
      err => logger.error('Redis Client Error', { params: { message: err.message } })
    );

    const publishInfoHandler = (machineId, info) => {
      const message = { hostId, machineId, info, action: 'info' };
      this.redisClient.publish(devInfoChannelName, JSON.stringify(message));
    };
    this.devices = new Devices({ publishInfoHandler });
    this.disconnectedDevices = {};
    // Ping each client every 30 sec, with two retries
    this.ping_interval = setInterval(this.pingCheck, 20000);
    // Check every 30 sec if a device disconnection alert is needed
    this.alert_interval = setInterval(this.triggerAlertWhenNeeded, 30000);
  }

  /**
   * Returns true if web socket is alive and can process messages
   */
  isSocketAlive (socket) {
    return socket && ![socket.CLOSING, socket.CLOSED].includes(socket.readyState);
  }

  /**
   * Register the callback for updating the stats info
   */
  registerStatusCallback (callback) {
    this.statusCallback = callback;
  }

  /**
   * Publish the status from stats-info on the devices channel
   */
  publishStatus (machineId, info) {
    const action = 'status';
    this.redisClient.publish(devInfoChannelName, JSON.stringify({
      hostId, machineId, action, info
    }));
  }

  /**
   * Process a message received on channel from a different host
   * @param  {string} channel the channel where the message is published
   * @param  {string} message the message to process
   * @return {void}
   */
  processChannelMessage (channel, message) {
    if (channel === hostChannelName) {
      // websocket response was received on a different host and published on the channel
      logger.debug('Response received on the hosts channel', {
        params: { channel, hostId }
      });
      // Forwarded payload has no socket identity. Null keeps the existing
      // cross-server resolve path; the socket handler passes a real id.
      this.processDeviceMessage(null, message);
    } else if (channel === devInfoChannelName) {
      // all devices will publish their state on this common channel
      const { hostId: remoteHostId, machineId, action, info } = JSON.parse(message);
      if (remoteHostId && hostId !== remoteHostId && machineId && action) {
        if (action === 'info' && info?.constructor === Object) {
          const fields = Object.keys(info);
          if (fields.length === 1) {
            // only update one parameter
            this.devices.updateDeviceInfo(machineId, fields[0], info[fields[0]], false);
          } else {
            // set the new device info
            this.devices.setDeviceInfo(machineId, info, false);
          }
        } else if (action === 'status' && info?.constructor === Object) {
          // status message from the get-device-stats request received
          this.statusCallback(machineId, info);
        } else if (action === 'disconnect') {
          // deviceDisconnect method was called on the host to which device was not connected
          // the broadcast message was published in order to disconnect the device
          this.devices.disconnectDevice(machineId);
        } else if (action === 'disconnected') {
          // the 'disconnected' event is received from another server
          // check if the device was reconnected to this server after the event was sent
          const { socket } = this.devices.getDeviceInfo(machineId) ?? {};
          if (!this.isSocketAlive(socket)) {
            // the device is disconnected, deviceInfo should be removed
            this.devices.removeDeviceInfo(machineId);
          }
        } else if (action === 'pong') {
          // the device is alive, set info in memory if it does not exist
          if (!this.isConnected(machineId)) {
            this.devices.setDeviceInfo(machineId, info, false);
          }
          // must be removed from disconnectedDevices to prevent scheduled disconnect notification
          if (this.disconnectedDevices.hasOwnProperty(machineId)) {
            delete this.disconnectedDevices[machineId];
          }
        }
      }
    } else if (channel.startsWith(deviceChannelPrefix + ':')) {
      // a message for the device websocket is received from another host
      const machineId = channel.replace(deviceChannelPrefix + ':', '');
      // check if device is connected and send the message on socket
      const { socket } = this.devices.getDeviceInfo(machineId) ?? {};
      if (this.isSocketAlive(socket)) {
        // the sequence key is already injected into the message
        socket.send(message);
      } else {
        logger.warn('Websocket message received on Redis channel but device is disconnected',
          { params: { channel, machineId, message } }
        );
        // the socket is disconnected hence unsubscribing from the channel
        this.subscriber.unsubscribe(channel);
      }
    } else {
      logger.warn('Message received on unknown channel', { params: { channel, message } });
    }
  }

  normalizeDeviceResponse (seq, rawMsg) {
    if (rawMsg == null) return rawMsg;

    // Handle legacy agents that return JSON strings and newer agents that compress responses
    if (typeof rawMsg === 'string') {
      const trimmed = rawMsg.trim();

      if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
        try {
          return JSON.parse(trimmed);
        } catch (error) {
          logger.debug('Failed to parse JSON device message', {
            params: { seq, error: error.message }
          });
        }
      }

      try {
        const inflated = zlib.inflateSync(Buffer.from(rawMsg, 'base64')).toString();
        const parsed = JSON.parse(inflated);
        logger.debug('Inflated compressed device message', { params: { seq } });
        return parsed;
      } catch (error) {
        logger.debug('Failed to inflate device message', {
          params: { seq, error: error.message }
        });
        return rawMsg;
      }
    }

    return rawMsg;
  }

  /**
   * Process the response message from device
   * It can be received directly from websocket
   * or from different server to which the device is connected
   * @param  {string|null} machineId sender machine id, or null when forwarded
   * @param  {string} message the message to process
   * @return {void}
   */
  processDeviceMessage (machineId, message) {
    const classified = classifyDeviceResponse(message, machineId, null);
    if (classified.status === 'invalid-json') {
      logger.warn('Failed to parse device message', {
        params: { machineId, error: classified.error.message }
      });
      return;
    }
    const parsed = classified.parsed;
    const { seq, msg } = parsed;
    if (!seq) return;
    const {
      resolver,
      rejecter,
      validator,
      tohandle,
      machineId: boundMachineId
    } = this.msgQueue[seq] ?? {};
    if (classifyDeviceResponse(message, machineId, boundMachineId).status === 'ignored') {
      logger.warn('Ignoring device response with mismatched machineId', {
        params: { seq, machineId, boundMachineId }
      });
      return;
    }
    if (typeof resolver === 'function') {
      const normalizedMsg = this.normalizeDeviceResponse(seq, msg);
      const response = (normalizedMsg && typeof normalizedMsg === 'object')
        ? normalizedMsg
        : { ok: false, message: normalizedMsg };
      const isOk = response?.ok === true || response?.ok === 1;
      if (!isOk) {
        logger.warn('Device responded with non-OK message', {
          params: {
            seq,
            response
          }
        });
      }
      // Only validate device's response if the device processed the message
      // successfully, to prevent validation errors due to the mismatch
      // between the message schema and the error returned by the device
      const { valid, err } = isOk
        ? validator(response.message)
        : { valid: true, err: '' };

      if (!valid) {
        const validatorName = validator.name;
        const content = JSON.stringify(response.message);
        rejecter(
          new Error(
            `message validation failed: ${err}. validator=${validatorName}, msg=${content}`
          )
        );
      } else {
        resolver(response);
      }
      // Remove timeout and Delete message queue entry for this seq
      clearTimeout(tohandle);
      delete this.msgQueue[seq];
      return;
    }

    // if resolver is not set that means another server is responsible for processing
    // websocket response will be forwarded to hostId which was set while sending the message
    const sequenceKey = `${sequencePrefix}:${seq}`;
    this.redisClient.get(sequenceKey, (error, remoteHostId) => {
      if (error) {
        logger.warn('Failed to get socket sequence data in redis', {
          params: { sequenceKey, error }
        });
        return;
      }
      if (remoteHostId) {
        if (remoteHostId && remoteHostId !== hostId) {
          // publish the response message for the remote host
          this.redisClient.publish(`${hostChannelPrefix}:${remoteHostId}`, message);
          logger.debug('Response published on the hosts channel', {
            params: { remoteHostId, sequenceKey, hostId }
          });
        };
      } else {
        // the response will not be delivered to the remote host
        // maybe sequenceExpireTime should be increased
        logger.warn('Sequence key expired in redis', {
          params: { sequenceKey, sequenceExpireTime }
        });
      }
    });
  }

  /**
   * Checks websocket status for all connected devices.
   * The function iterates the connected devices and sends
   * a ping request for each of them.
   * @return {void}
   */
  pingCheck () {
    this.getAllDevices().forEach(deviceID => {
      const { socket } = this.devices.getDeviceInfo(deviceID);
      const connectDeviceKey = `${connectDevicePrefix}:${deviceID}`;
      this.redisClient.get(connectDeviceKey, (error, remoteHostId) => {
        if (error) {
          logger.warn('Failed to get device connection state in redis', {
            params: { deviceId: deviceID }
          });
          return;
        }
        if (!remoteHostId) {
          // connection state expired, the device is not connected to any host
          // the device info data should be removed
          this.devices.removeDeviceInfo(deviceID);
          logger.debug('The device connection state expired in redis', {
            params: { deviceId: deviceID }
          });
        }
        if (socket) {
          const { readyState, CLOSING, CLOSED } = socket;
          // Don't try to ping a closing or already closed socket
          if (remoteHostId !== hostId || [CLOSING, CLOSED].includes(readyState)) {
            this.closeConnection(deviceID);
            return;
          }
          if (socket.isAlive <= 0) {
            logger.warn('Terminating device due to ping failure', {
              params: { deviceId: deviceID }
            });
            return socket.terminate();
          }
          // Decrement is Alive, if after few retries it reaches zero,
          // ping fails and we terminate connection
          socket.isAlive -= 1;
          socket.ping();
        }
      });
    });
  }

  /**
   * Registers a callback function for a module that
   * will be called when a device connects to the MGMT.
   * @param  {string}   name     the name of the module that registers the callback
   * @param  {Callback} callback the callback to be registered
   * @return {void}
   */
  registerConnectCallback (name, callback) {
    this.connectCallbacks[name] = callback;
  }

  /**
   * Removes a previously registered connect callback function.
   * @param  {string} name the name of the module that registers the callback
   * @return {void}
   */
  unregisterConnectCallback (name) {
    delete this.connectCallbacks[name];
  }

  /**
   * Registers a callback function for a module that
   * will be called when a device disconnects from the MGMT.
   * @param  {string}   name     the name of the module that registers the callback
   * @param  {Callback} callback the callback to be registered
   * @return {void}
   */
  registerCloseCallback (name, callback) {
    this.closeCallbacks[name] = callback;
  }

  /**
   * Removes a previously registered close callback function.
   * @param  {string} name the name of the module that registers the callback
   * @return {void}
   */
  unregisterCloseCallback (name) {
    delete this.closeCallbacks[name];
  }

  /**
   * Calls all registered callback for the provided type of callback
   * @param  {Object} cbObj  the callback object (connect/disconnect callbacks)
   * @param  {string} device the machine id of the device
   * @return {void}
   */
  callRegisteredCallbacks (cbObj, device) {
    Object.keys(cbObj).forEach(name => {
      cbObj[name](device);
    });
  }

  /**
   * Verifies the query parameters section of a url.
   * The main purpose of this method is to protect
   * against HTTP pollution attacks.
   * @param  {Array}   queryParams the array of query parameters of some url
   * @return {boolean} true if the url params are valid, false otherwise
   */
  checkUrlQueryParams (queryParams) {
    // Search for duplicate parameters in the query. If
    // getAll() returns an array with multiple elements,
    // it means the parameter appeared more than once in
    // the query string, which is considered invalid.
    for (const name of queryParams.keys()) {
      if (queryParams.getAll(name).length > 1) return false;
    }
    return true;
  }

  /**
   * Verifies a device before creating the websocket connection.
   * This is a callback method that is called by the websocket
   * as part of the websocket protocol handshake process.
   * @param  {Object}   info information about the websocket connect request
   * @param  {Callback} done a callback used to signal the results to the websocket
   * @return {void}
   */
  async verifyDevice (info, done) {
    // Non-browser WebSocket clients (e.g. the Python fwagent) don't send an
    // Origin header, so building the URL from it can produce "undefined/..."
    // and throw ERR_INVALID_URL. Only req.url's path/query matter here, so
    // parse it against an arbitrary base instead of relying on Origin.
    const connectionURL = new URL(info.req.url, 'http://device-connection');
    const ip = info.req.headers['x-forwarded-for'] || info.req.connection.remoteAddress;
    // Enhanced logging for connection debugging
    const deviceId = connectionURL ? connectionURL.pathname.replace(/^\/+/, '') : '';
    const token = connectionURL?.searchParams?.get('token');
    const debugIps = ['::ffff:122.194.232.225'];

    logger.info('Device connection attempt', {
      params: {
        ip,
        deviceId,
        headers: info.req.headers,
        token: token
          ? {
              length: token.length,
              preview: `${token.substring(0, 32)}...`
            }
          : null,
        // Path only. The query string carries the device JWT and must not be logged.
        url: connectionURL.pathname,
        origin: info.req.headers.origin,
        timestamp: new Date().toISOString()
      }
    });

    // Extra debug logging for specific IPs
    if (debugIps.includes(ip) && token) {
      logger.debug('Debug connection details', {
        params: {
          ip,
          deviceId,
          tokenLength: token.length,
          tokenStart: token.substring(0, 16)
        }
      });
    }

    if (!deviceId) {
      logger.warn('Device connection rejected - missing device ID', { ip });
      return done(false, 400);
    }

    // Handshake token debug logging is handled later in the connection flow

    if (
      !connectionURL ||
      !connectionURL.pathname ||
      !connectionURL.pathname.substr(1) ||
      !connectionURL.searchParams ||
      !this.checkUrlQueryParams(connectionURL.searchParams) ||
      !connectionURL.searchParams.get('token')
    ) {
      logger.warn('Device verification failed', {
        params: {
          origin: info.origin,
          deviceId: connectionURL ? connectionURL.pathname : ''
        }
      });
      return done(false, 400);
    }

    // Verify agent version compatibility
    if (!info.req.headers['user-agent']) {
      logger.warn('Received connection request without user-agent field', {
        params: { deviceId: connectionURL.pathname }
      });
      return done(false, 400);
    }

    const agentVersion = info.req.headers['user-agent'].split('/')[1];
    const { valid, err } = verifyAgentVersion(agentVersion);
    if (!valid) {
      logger.warn('Agent version verification failed', {
        params: { deviceId: connectionURL.pathname, err: err }
      });
      return done(false, 400);
    }

    // Extract machineId from URL path. The token payload is decoded only so a
    // mismatched machine_id can be rejected. deviceToken stays a stored
    // credential checked by the database lookup below; do not jwt.verify it.
    const urlMachineId = connectionURL.pathname.substring(1);
    let machineIdFromToken = null;
    try {
      const token = connectionURL.searchParams.get('token');
      if (token) {
        const parts = token.split('.');
        if (parts.length === 3) {
          const payload = JSON.parse(Buffer.from(parts[1], 'base64').toString());
          machineIdFromToken = payload.machine_id || null;
        }
      }
    } catch (err) {
      logger.warn('Failed to decode JWT token', {
        params: { err: err.message }
      });
    }

    const identity = resolveUpgradeMachineId(urlMachineId, machineIdFromToken);
    if (!identity.ok) {
      logger.warn('Device ID mismatch between URL and JWT token', {
        params: {
          urlDeviceId: urlMachineId,
          tokenMachineId: machineIdFromToken
        }
      });
      return done(false, identity.status, identity.message);
    }

    const machineId = identity.machineId;

    devices
      .find({
        machineId: machineId,
        deviceToken: connectionURL.searchParams.get('token')
      })
      .then(
        async resp => {
          if (resp.length === 1) {
            // exactly one token found
            // Check if device approved
            if (resp[0].isApproved) {
              // If there's already an open connection for the device, close
              // it before opening the new one. Remove all listeners on the
              // 'socket close' event, to prevent calling the registered callbacks.
              // This might happen if the device opens a new connection before the
              // MGMT had the chance to close the current one (for example, when a
              // device changes the IP address of the interface connected to the MGMT).
              const devInfo = this.devices.getDeviceInfo(machineId);
              if (devInfo && devInfo.ready === true && devInfo.socket) {
                logger.info('Closing device old connection', {
                  params: { machineId: machineId }
                });
                devInfo.socket.removeAllListeners('close');
                devInfo.socket.terminate();
              }

              // Validate account subscription
              const checkCancledSubscription = await Accounts.countDocuments(
                { _id: resp[0].account, isSubscriptionValid: false }
              );
              if (checkCancledSubscription > 0) {
                throw createError(402, 'Your subscription is canceled');
              }

              this.devices.setDeviceInfo(machineId, {
                org: resp[0].org.toString(),
                name: resp[0].name,
                deviceObj: resp[0]._id,
                machineId: resp[0].machineId,
                version: resp[0].versions.agent,
                ready: false,
                running: devInfo ? devInfo.running : null,
                notificationsHash: devInfo ? devInfo.notificationsHash : '',
                alerts: devInfo ? devInfo.alerts : ''
              });

              // if the device is reconnected to the same server
              // the 'waitPause' flag should be cleared
              deviceQueues.resetWaitPause(machineId);

              // set device connection state flag used by other servers
              const connectDeviceKey = `${connectDevicePrefix}:${machineId}`;
              this.redisClient.setex(connectDeviceKey, connectExpireTime, hostId);

              // device is connected to websocket, now listen to messages on redis channel
              this.subscriber.subscribe(`${deviceChannelPrefix}:${machineId}`);

              info.req.authenticatedMachineId = machineId;
              return done(true);
            } else {
              throw createError(403, 'Device found but not approved yet');
            }
          } else if (resp.length === 0) {
            throw createError(404, 'Device not found');
          } else {
            throw createError(500, 'General error');
          }
        },
        err => {
          throw err;
        }
      )
      .catch(err => {
        // Log unapproved devices in debug level only
        if (err.status !== 403) {
          logger.warn('Device connection failed', {
            params: {
              deviceId: connectionURL.pathname,
              err: err.message,
              status: err.status
            }
          });
        } else {
          logger.debug('Device connection failed', {
            params: {
              deviceId: connectionURL.pathname,
              err: err.message,
              status: err.status
            }
          });
        }
        return done(false, err.status);
      });
  }

  /**
   * A callback function called by the websocket
   * module when a new connection is opened.
   * @param  {Object} socket the connection's socket
   * @param  {Object} req    the http GET request sent by the device
   * @return {void}
   */
  createConnection (socket, req) {
    const connectionURL = new URL(req.url, 'http://device-connection');
    const machineId = req.authenticatedMachineId;
    const deviceInfo = this.devices.getDeviceInfo(machineId);

    if (!deviceInfo) {
      logger.warn('Closing device socket - missing device info', {
        params: { machineId }
      });
      try {
        if (typeof socket.close === 'function') {
          socket.close();
        }
        if (typeof socket.destroy === 'function') {
          socket.destroy();
        }
      } catch (err) {
        logger.warn('Failed to destroy socket missing device info', {
          params: { machineId, error: err.message }
        });
      }
      return;
    }

    // Set the received socket and update device state
    deviceInfo.socket = socket;
    deviceInfo.ready = true;
    deviceInfo.connectTime = new Date().getTime();
    deviceInfo.isConnected = true; // Explicitly set connection state

    // Update device in database to reflect connection
    devices.findOneAndUpdate(
      { machineId },
      { $set: { isConnected: true, lastConnected: new Date() } },
      { new: true }
    ).catch(err => {
      logger.error('Failed to update device connection state', {
        params: { machineId, error: err.message }
      });
    });

    // Notify device connection status change
    const message = {
      hostId,
      machineId,
      info: { ...deviceInfo, socket: null, isConnected: true },
      action: 'connected'
    };
    this.redisClient.publish(devInfoChannelName, JSON.stringify(message));

    // Initialize to alive connection, with 3 retries
    socket.isAlive = 4;
    socket.on('pong', () => {
      // Pong received, reset retries
      socket.isAlive = 4;
      // update device connection state flag used by other hosts
      const connectDeviceKey = `${connectDevicePrefix}:${machineId}`;
      this.redisClient.setex(connectDeviceKey, connectExpireTime, hostId);
      // publish the device info to update missed connection state on other servers
      const deviceInfo = this.devices.getDeviceInfo(machineId);
      const message = {
        hostId, machineId, info: { ...deviceInfo, socket: null }, action: 'pong'
      };
      this.redisClient.publish(devInfoChannelName, JSON.stringify(message));
    });

    socket.on('message', (message) => {
      // response from the device received
      this.processDeviceMessage(machineId, message);
    });

    socket.on('error', err => {
      logger.error('Websocket error', {
        params: {
          err: err.message
        }
      });
    });
    socket.on('close', () => this.closeConnection(machineId));

    // Query device for additional required information (such as
    // device version, network information, tunnel keys, etc.)
    // Only after getting the device's response and updating
    // the information, the device can be considered ready.
    this.sendDeviceInfoMsg(machineId, deviceInfo.deviceObj, deviceInfo.org, true);
    (async () => {
      // Clear any previous disconnected marker for this machine
      delete this.disconnectedDevices[machineId];
      const { org, name, deviceObj } = deviceInfo;

      // Safely parse token for debug purposes (do not log full token)
      try {
        const debugToken = connectionURL && connectionURL.searchParams
          ? connectionURL.searchParams.get('token')
          : null;

        if (debugToken) {
          const prefix = debugToken.slice(0, 8);
          logger.debug('Device handshake token seen', {
            params: {
              deviceId: connectionURL ? connectionURL.pathname : '',
              tokenPrefix: prefix,
              tokenLength: debugToken.length
            }
          });
        } else {
          logger.debug('Device handshake token absent', {
            params: { deviceId: connectionURL ? connectionURL.pathname : '' }
          });
        }
      } catch (e) {
        logger.debug('Failed to parse handshake token for debug', {
          params: { err: e && e.message }
        });
      }

      // Send a lightweight notification that the device connected.
      // The notifications manager expects an array of notification objects.
      try {
        await notificationsMgr.sendNotifications([{
          org: org,
          title: 'Device connected',
          details: `Device ${name} connected`,
          eventType: 'Device connection',
          targets: {
            deviceId: deviceObj ? deviceObj._id : null,
            tunnelId: null,
            interfaceId: null
          },
          resolved: false
        }]);
      } catch (e) {
        logger.error('Failed to send device connected notification', {
          params: { err: e && e.message }
        });
      }
    })();
  }

  /**
   * Gets the tunnel numbers of all tunnels that don't have
   * the information about the tunnels keys in the database.
   * @async
   * @param  {string} deviceId The mongodb id of the device
   * @return {Array}           An array of tunnels numbers of the tunnels
   *                           that require keys information from the device
   */
  async getTunnelsWithEmptyKeys (deviceId) {
    // Retrieve all device's tunnels that
    // don't have tunnel parameters
    const result = await tunnelsModel.find({
      $and: [
        { $or: [{ deviceA: deviceId }, { deviceB: deviceId }] },
        { isActive: true },
        { encryptionMethod: 'psk' },
        {
          $or: [
            { tunnelKeys: { $exists: false } },
            { tunnelKeys: null }
          ]
        }
      ]
    });
    return result.map(tunnel => tunnel.num);
  }

  /**
   * Updates the keys for each of the tunnels sent by
   * the device in the management database
   * @async
   * @param  {Array} tunnels An array of tunnels information
   * @return {void}
   */
  async updateTunnelKeys (org, tunnels) {
    // Update all tunnels with the keys sent by the device
    const tunnelsOps = [];
    for (const tunnel of tunnels) {
      const { id, key1, key2, key3, key4 } = tunnel;
      tunnelsOps.push({
        updateOne:
          {
            filter: { org, num: id },
            update: { $set: { tunnelKeys: { key1, key2, key3, key4 } } },
            upsert: false
          }
      });
    }
    return tunnelsModel.bulkWrite(tunnelsOps);
  }

  /**
   * Checks if reconfig hash is changed on the device.
   * and applies new parameters if need
   * @async
   * @param  {Object} origDevice instance of the device from db
   * @param  {Object} deviceInfo data received on get-device-info message
   * @return {void}
   */
  async reconfigCheck (origDevice, deviceInfo) {
    const machineId = origDevice.machineId;
    const prevDeviceInfo = this.devices.getDeviceInfo(machineId);
    // Check if reconfig was changed
    if ((prevDeviceInfo === undefined) || (deviceInfo.message.reconfig &&
      prevDeviceInfo.reconfig !== deviceInfo.message.reconfig)) {
      const needReconfig = origDevice.interfaces && deviceInfo.message.network.interfaces &&
        deviceInfo.message.network.interfaces.length > 0;

      if (needReconfig) {
        // Currently we allow only one change at a time to the device,
        // to prevent inconsistencies between the device and the MGMT database.
        // Therefore, we block the request if there's a pending change in the queue.
        // The reconfig hash is not updated so it will try to process again in 10 sec
        if (origDevice.pendingDevModification) {
          throw new Error('Failed to apply new config, only one device change is allowed');
        }

        const incomingInterfaces = deviceInfo.message.network.interfaces;
        const deviceId = origDevice._id.toString();

        try {
          // Reconcile and persist interface inventory through the tenant-scoped,
          // optimistic-concurrency applier (skips DB write when unchanged).
          const applyResult = await applyInterfaceInventory({
            deviceModel: devices,
            deviceId: origDevice._id,
            org: origDevice.org,
            account: origDevice.account,
            reportedInterfaces: incomingInterfaces
          });

          const { interfaces, mergeResult } = applyResult;
          const baseDevice = applyResult.prevDevice || applyResult.device || origDevice;
          const { org, _id: devObjectId, name } = baseDevice;

          for (const rec of mergeResult.recoveredDevIds) {
            logger.warn('Recovered devId via MAC match for interface with missing devId', {
              params: {
                machineId,
                interface: rec.existing.name,
                MAC: rec.existing.MAC,
                devId: rec.devId
              }
            });
          }

          for (const missing of mergeResult.missingInterfaces) {
            logger.warn('Missing interface configuration in the get-device-info message', {
              params: {
                reconfig: deviceInfo.message.reconfig,
                machineId: machineId,
                interface: missing
              }
            });
          }

          for (const { existing: i, reported: updatedConfig } of mergeResult.matchedPairs) {
            const linkStatusChanged = (updatedConfig.link === 'up' && i.linkStatus !== 'up') ||
              (updatedConfig.link === 'down' && i.linkStatus !== 'down');
            // send a notification if the link's status has been changed
            if (linkStatusChanged) {
              const linkStatus = (updatedConfig.link).toUpperCase();
              const resolved = updatedConfig.link === 'up' && i.linkStatus !== 'up';
              logger.info(`Link status changed to ${updatedConfig.link} in device ${name}`,
                { params: { interface: i } });
              await notificationsMgr.sendNotifications([{
                org: org,
                title: resolved ? '[resolved] Link status change' : 'Link status change',
                details: `Link ${i.name} ${i.IPv4} is ${linkStatus} in device ${name}`,
                eventType: 'Link status',
                targets: {
                  deviceId: devObjectId,
                  tunnelId: null,
                  interfaceId: i._id
                },
                resolved
              }]);
            }
          }

          // We create a new instance of events class
          // to know changedDevice and changedTunnels
          let events = new DeviceEvents();

          const plainJsDevice = typeof baseDevice.toObject === 'function'
            ? baseDevice.toObject({ minimize: false })
            : { ...baseDevice };

          // add current device to changed devices in order to run modify process for it
          await events.addChangedDevice(baseDevice._id, baseDevice);

          await events.analyze(plainJsDevice, interfaces);

          // Update the reconfig hash before applying to prevent infinite loop
          this.devices.updateDeviceInfo(machineId, 'reconfig', deviceInfo.message.reconfig);
          this.devices.updateDeviceInfo(machineId, 'version', deviceInfo.message.device);

          // Apply the new config and rebuild tunnels if need
          logger.info('Applying new configuration from the device', {
            params: {
              reconfig: deviceInfo.message.reconfig,
              machineId
            }
          });

          // modify jobs
          const modifyDevices = await events.prepareModifyDispatcherParameters();
          const completedTasks = {};

          for (const modified in modifyDevices) {
            const { tasks } = await modifyDeviceDispatcher.apply(
              [modifyDevices[modified].orig],
              { username: 'system' },
              {
                org: modifyDevices[modified].orig.org.toString(),
                newDevice: modifyDevices[modified].updated,
                sendAddTunnels: events.activeTunnels,
                sendRemoveTunnels: events.pendingTunnels,
                ignoreTasks: completedTasks[modifyDevices[modified].orig._id] ?? []
              }
            );

            // In case of tunnel between two devices (a and b) and static routes
            // in both devices via the tunnel.
            //
            // Once one of the interfaces loses his IP,
            // the events logic set the tunnel and all the routes (in both devices) to pending state
            // and we need to send jobs to both devices to remove the pending configurations.
            //
            // On the first iteration of this "modifyDevices" loop,
            // the modifyDevice detects that it needs to send remove tunnels and routes jobs
            // for both devices.
            //
            // So once we come to the second iteration of the loop,
            // we need to prevent job duplications and don't send remove tunnel and routes again.
            //
            // Hance, on every iteration, we save the sent jobs in a map object
            //  { deviceId: sentTasksArray }
            // And we pass the devices' sent jobs as a parameter. Then,
            // the modifyDevice logic knows to ignore those tasks.
            for (const deviceId in tasks) {
              if (!(deviceId in completedTasks)) {
                completedTasks[deviceId] = [];
              }
              completedTasks[deviceId].push(...tasks[deviceId]);
            }

            // send tunnel jobs only on the first iteration to prevent job duplications.
            // Hance on end of first iteration, clear the tunnels sets.
            events.activeTunnels.clear();
            events.pendingTunnels.clear();
          }

          // remove the variable from the memory.
          events = null;
        } catch (err) {
          // if there are many errors in a row, we block the get-device-info loop
          const { allowed, blockedNow } = await reconfigErrorsLimiter.use(deviceId);
          if (!allowed && blockedNow) {
            logger.error('Reconfig errors rate-limit exceeded', { params: { deviceId } });
            const { org, name } = origDevice;
            await notificationsMgr.sendNotifications([{
              org,
              title: 'Unsuccessful self-healing operations',
              eventType: 'Failed self-healing',
              targets: {
                deviceId,
                tunnelId: null,
                interfaceId: null
              },
              details: `Unsuccessful updating device ${name} data. Please contact flexiWAN support`,
              isInfo: true,
              resolved: true
            }]);
          }

          logger.error('Failed to apply new configuration from device', {
            params: { device: machineId, err: err.message }
          });
        }
      }
    }
  }

  /**
   * Sends a get-info message to the device. The device
   * should reply with information regarding the software
   * versions of the different components running on it.
   * @async
   * @param  {string} machineId the device machine id
   * @param  {string} deviceId the device mongodb id
   * @param  {string} org the device organization id
   * @param  {boolean} isNewConnection flag to specify whether target device is a new connection
   * @return {void}
   */
  async sendDeviceInfoMsg (machineId, deviceId, org, isNewConnection = false) {
    const validateDevInfoMessage = msg => {
      const devInfoSchema = Joi.object().keys({
        device: Joi
          .string()
          .pattern(/^[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}$/)
          .required(),
        components: Joi.object({
          agent: Joi.object()
            .keys({ version: Joi.string().required() })
            .required(),
          router: Joi.object()
            .keys({ version: Joi.string().required() })
            .required(),
          vpp: Joi.object()
            .keys({ version: Joi.string().required() })
            .required(),
          frr: Joi.object()
            .keys({ version: Joi.string().required() })
            .required(),
          edgeui: Joi.object()
            .keys({ version: Joi.string().required() })
            .optional()
        }),
        stats: Joi.object().optional(),
        network: Joi.object().optional(),
        tunnels: Joi.array().optional(),
        jobs: Joi.array().optional(),
        reconfig: Joi.string().allow('').optional(),
        ikev2: Joi.object({
          certificateExpiration: Joi.string().allow('').optional(),
          error: Joi.string().allow('').optional()
        }).allow({}).optional(),
        cpuInfo: Joi.object().optional(),
        distro: Joi.object().optional()
      }).custom((obj, helpers) => {
        for (const [component, info] of Object.entries(
          obj.components
        )) {
          const ver = info.version;
          if (!(isSemVer(ver) || isVppVersion(ver))) {
            return helpers.message(`invalid ${component} version ${ver}`);
          }
        }
        return obj;
      });

      const result = devInfoSchema.validate(msg);
      if (result.error) {
        return { valid: false, err: result.error.details[0].message };
      }

      return { valid: true, err: '' };
    };

    try {
      const emptyTunnels = await this.getTunnelsWithEmptyKeys(deviceId);
      const message = { entity: 'agent', message: 'get-device-info', params: { tunnels: [] } };
      if (emptyTunnels.length > 0) {
        message.params.tunnels = emptyTunnels;
      }

      // Get the last 16 failed jobs from the jobs database. The number 16 is because devices
      // keep only the last 16 run jobs in their jobs database, so no point of
      // requesting more than that from the jobs database as well.
      const failedJobs = [];
      await deviceQueues.iterateJobsByOrg(org,
        'failed', (job) => {
          const { _id, error } = jobService.selectJobsParams(job);
          if (error?.errors?.[0]?.error === 'Send Timeout') {
            failedJobs.push(_id);
          }
          return true;
        }, 0, -1, 'desc', 0, 16, [{ key: 'type', op: '==', val: machineId }]
      );
      message.params.jobs = failedJobs;

      const deviceInfo = await this.deviceSendMessage(
        null,
        machineId,
        message,
        undefined,
        '',
        validateDevInfoMessage
      );

      logger.debug('Device info message sent', { params: { deviceId: deviceId } });
      if (!deviceInfo.ok) {
        throw new Error(`device reply: ${deviceInfo.message}`);
      }

      const versions = { device: deviceInfo.message.device };
      for (const [component, info] of Object.entries(
        deviceInfo.message.components
      )) {
        versions[component] = info.version;
      }

      const origDevice = await devices.findOne(
        { _id: deviceId }
      ).populate('interfaces.pathlabels', '_id name type');

      if (!origDevice) {
        logger.warn('Device not found in DB', {
          params: { device: machineId }
        });
        this.deviceDisconnect(machineId);
        return;
      }

      // when receiving cpuInfo from device, we need to keep the configured value
      const cpuInfo = getCpuInfo({
        ...deviceInfo.message.cpuInfo,
        configuredVppCores: origDevice.cpuInfo.configuredVppCores
      });
      origDevice.cpuInfo = cpuInfo;
      origDevice.versions = versions;
      origDevice.distro = {
        version: deviceInfo.message?.distro?.version ?? '',
        codename: deviceInfo.message?.distro?.codename ?? ''
      };
      await origDevice.save();

      const { expireTime, jobQueued } = origDevice.IKEv2;

      const { encryptionMethod } = await orgModel.findOne({ _id: origDevice.org });
      const { ikev2 } = deviceInfo.message;
      let needNewIKEv2Certificate = false;
      if (encryptionMethod === 'ikev2' && getMajorVersion(deviceInfo.message.device) >= 4) {
        if (!ikev2) {
          needNewIKEv2Certificate = true;
        } else if (ikev2.error) {
          logger.warn('IKEv2 certificate error on device', {
            params: { deviceId, err: ikev2.error }
          });
          needNewIKEv2Certificate = true;
        } else {
          const dbExpireTime = expireTime ? expireTime.getTime() : 0;
          const devExpireTime = (new Date(ikev2.certificateExpiration)).getTime();
          // check if expiration is different on agent and management
          // or certificate is about to expire
          if (devExpireTime !== dbExpireTime || dbExpireTime < getRenewBeforeExpireTime()) {
            needNewIKEv2Certificate = true;
          } else {
            this.devices.updateDeviceInfo(machineId, 'certificateExpiration', dbExpireTime);
          }
        }
      }

      if (needNewIKEv2Certificate && !jobQueued) {
        queueCreateIKEv2Jobs(
          [origDevice],
          'system',
          origDevice.org
        ).then(jobResults => {
          logger.info('Create a new IKEv2 certificate device job queued', {
            params: { job: jobResults[0] }
          });
        });
      }

      const { tunnels } = deviceInfo.message;
      if (Array.isArray(tunnels) && tunnels.length > 0) {
        await this.updateTunnelKeys(origDevice.org, tunnels);
      }

      const { jobs } = deviceInfo.message;
      if (jobs && Array.isArray(jobs)) {
        jobs.forEach(job => {
          deviceQueues.getJobById(job.job_id).then(jobToUpdate => {
            if (!jobToUpdate) {
              // This might happen, for example, when the job was deleted
              // in the interval between send device info request from the
              // management and the actual response from device.
              return;
            }
            if (jobToUpdate.data.metadata.jobUpdated) {
              // Updated already
              return;
            }
            if (job.state === 'complete' && jobToUpdate._state === 'failed') {
              logger.info('Updating job result received from device', {
                params: { deviceId: deviceId, job_id: job.job_id, state: job.state }
              });
              jobToUpdate.complete();
              jobToUpdate.error('');
              jobToUpdate.data.metadata.jobUpdated = true;
              jobToUpdate.save();
            }
            if (job?.errors?.length > 0) {
              logger.info('Updating job result received from device', {
                params: { deviceId: deviceId, job_id: job.job_id, state: job.state }
              });
              jobToUpdate.error(JSON.stringify({ errors: job.errors }));
              // unlike the jobs which got marked as failed due to the send timeout, in the case
              // of the upgrade-device-sw job, it is initially marked as complete, so need to
              // mark it as failed.
              if (job.request === 'upgrade-device-sw' || job.request === 'upgrade-linux-sw') {
                jobToUpdate.failed();
              }
              jobToUpdate.data.metadata.jobUpdated = true;
              jobToUpdate.save();
            }
          });
        });
      }

      // Check if config was modified on the device
      this.reconfigCheck(origDevice, deviceInfo);

      // tunnels can carry preshared keys; omit them from the log copy
      const loggedDeviceInfo = { ...deviceInfo };
      if (loggedDeviceInfo.message && typeof loggedDeviceInfo.message === 'object') {
        loggedDeviceInfo.message = { ...loggedDeviceInfo.message };
        delete loggedDeviceInfo.message.tunnels;
      }

      logger.info('Device info message response received', {
        params: { deviceId: deviceId, message: loggedDeviceInfo }
      });

      if (isNewConnection) {
        // This part should only be done on a new connection
        this.devices.updateDeviceInfo(machineId, 'ready', true);
        this.callRegisteredCallbacks(this.connectCallbacks, machineId);
      }
    } catch (err) {
      logger.error('Failed to receive info from device', {
        params: { device: machineId, err: err.message }
      });
      // the next connection should not be broken by timeout error of the previous one
      if (err.message !== 'Send Timeout') {
        this.deviceDisconnect(machineId);
      }
    }
  }

  /**
   * Checks whether a device is currently connected to the MGMT.
   * @param  {string} device device machine id
   * @return {boolean}       true if the device is connected, false otherwise
   */
  isConnected (device) {
    const deviceInfo = this.devices.getDeviceInfo(device);
    if (deviceInfo && deviceInfo.socket) {
      // Update device ready state when checking connection
      deviceInfo.ready = true;
      return true;
    }
    return false;
  }

  /**
   * This function periodically checks and alerts if a device has remained disconnected for
   * a specified duration.
  */
  async triggerAlertWhenNeeded () {
    if (!Object.keys(this.disconnectedDevices).length) {
      return;
    }
    const currentTime = new Date().getTime();
    for (const [device, deviceInfo] of Object.entries(this.disconnectedDevices)) {
      if (currentTime - deviceInfo.timeFirstUnresponsive >=
        configs.get('deviceDisconnectionAlertTimeout')) {
        const { org, deviceObj, name } = deviceInfo;
        await notificationsMgr.sendNotifications([
          {
            org: org,
            title: 'Device disconnection',
            details: `Device ${name} disconnected from management`,
            eventType: 'Device connection',
            targets: {
              deviceId: deviceObj,
              tunnelId: null,
              interfaceId: null
            }
          }
        ]);
        delete this.disconnectedDevices[device];
      }
    }
  }

  /**
   * Websocket close event callback, called when a connection is closed.
   * @param  {string} device device machine id
   * @return {void}
   */
  closeConnection (machineId) {
    const deviceInfo = this.devices.getDeviceInfo(machineId);
    if (!deviceInfo) return;
    // keep deviceInfo in memory, only remove the socket object
    // the device can be reconnected to another instance
    // deviceInfo will be removed when connectDeviceKey expires
    const connectDeviceKey = `${connectDevicePrefix}:${machineId}`;
    this.redisClient.get(connectDeviceKey, (error, remoteHostId) => {
      if (error) {
        logger.warn('Failed to get device connection state in redis', {
          params: { machineId }
        });
        return;
      }
      if (remoteHostId && remoteHostId !== hostId) {
        // the device is reconnected to another instance
        // keep deviceInfo in memory, only remove the socket object
        delete deviceInfo.socket;
      // the device is disconnected
      } else {
        // save the disconnection time
        const currentTime = new Date().getTime();
        if (!this.disconnectedDevices.hasOwnProperty(machineId)) {
          deviceInfo.timeFirstUnresponsive = currentTime;
          this.disconnectedDevices[machineId] = deviceInfo;
        }
        // deviceInfo should be removed and published to others
        this.devices.removeDeviceInfo(machineId);
        const message = { hostId, machineId, action: 'disconnected' };
        this.redisClient.publish(devInfoChannelName, JSON.stringify(message));
      }
    });
    this.callRegisteredCallbacks(this.closeCallbacks, machineId);
    logger.info('Device connection closed', { params: { deviceId: machineId } });
  }

  /**
   * Closes a device's websocket socket.
   * @param  {string} machineId device machine id
   * @return {void}
   */
  deviceDisconnect (machineId) {
    const info = this.devices.getDeviceInfo(machineId);
    // Update device in database to reflect disconnection
    devices.findOneAndUpdate(
      { machineId },
      { $set: { isConnected: false, lastDisconnected: new Date() } },
      { new: true }
    ).catch(err => {
      logger.error('Failed to update device disconnect state', {
        params: { machineId, error: err.message }
      });
    });

    if (this.isSocketAlive(info?.socket)) {
      this.devices.disconnectDevice(machineId);
    }
    // Always publish disconnect message to ensure state consistency
    const message = {
      hostId,
      machineId,
      action: 'disconnect',
      info: { isConnected: false }
    };
    this.redisClient.publish(devInfoChannelName, JSON.stringify(message));
  }

  /**
   * Returns an array of all device IDs, for all organizations
   * @return {Array} an array of all device IDs across all organizations.
   */
  getAllDevices () {
    return this.devices.getAllDevices();
  }

  /**
   * Gets all organizations ids with updated connection status
   * @return {Array} array of org ids
   */
  getConnectionStatusOrgs () {
    return this.devices.getConnectionStatusOrgs();
  }

  /**
   * Gets all devices with updated connection status
   * @param  {string} org the org id
   * @return {Object} an object of devices ids of the org grouped by status
   * or undefined if no updated statuses
   */
  getConnectionStatusByOrg (org) {
    return this.devices.getConnectionStatusByOrg(org);
  }

  /**
   * Deletes devices connection status for the org.
   * @param  {string} org the org id
   * @return {void}
   */
  clearConnectionStatusByOrg (org) {
    return this.devices.clearConnectionStatusByOrg(org);
  }

  /**
   * Returns the device info by device ID
   * @param  {string} deviceID device machine id
   * @return {Object}          contains socket, org, deviceObj
   */
  getDeviceInfo (deviceID) {
    return this.devices.getDeviceInfo(deviceID);
  }

  /**
   * Set device state by device ID
   * @param  {string} deviceID device machine id
   * @return void
   */
  setDeviceState (deviceID, state) {
    this.devices.updateDeviceInfo(deviceID, 'running', state);
  }

  /**
   * If org has value, it verifies that the device belongs to that org.
   * This is in order to make sure a user doesn't send messages to a
   * device that doesn't belong to him If org = null, it ignores the
   * org verification.
   * @param  {string}   org               organization that owns the device
   * @param  {string}   device            device machine id
   * @param  {object}   msg               message to be sent to the device
   * @param  {number}   timeout           The number of seconds to wait for an answer
   * @param  {string}   jobid             sends the job ID to the agent, if job is created
   * @param  {function} responseValidator a validator for validating the device response
   * @return {Promise}                    A promise the message has been sent
   */
  deviceSendMessage (
    org,
    device,
    msg,
    timeout = configs.get('jobTimeout', 'number'),
    jobid = '',
    responseValidator = () => {
      return { valid: true, err: '' };
    },
    sendOptions = null
  ) {
    const beforeSocketSend =
      sendOptions && typeof sendOptions.beforeSocketSend === 'function'
        ? sendOptions.beforeSocketSend
        : null;

    if (!beforeSocketSend) {
      const info = this.devices.getDeviceInfo(device);
      const seq = this.msgSeq++;

      // this sequence key will be used for both websocket and redis messages
      const key = `${seq}:${getRandom(8)}`;

      const msgQ = this.msgQueue;
      const p = new Promise((resolve, reject) => {
        if (org == null || (info?.org === org)) {
          // Increment seq and update queue with resolve function for this promise,
          // set timeout to clear when no response received
          const tohandle = setTimeout(() => {
            reject(new TypedError(ErrorTypes.TIMEOUT, 'Send Timeout'));
            // delete queue for this seq
            delete msgQ[key];
          }, timeout);
          msgQ[key] = {
            resolver: resolve,
            rejecter: reject,
            tohandle,
            validator: responseValidator,
            machineId: device
          };

          const messageToDevice = JSON.stringify({ seq: key, hostId, msg, jobid });

          // set the current host responsible for this websocket message
          // if the device will be reconnected to another host before receiving the socket response
          // it will be redirected to this host by sequenceKey
          const sequenceKey = `${sequencePrefix}:${key}`;
          this.redisClient.setex(sequenceKey, sequenceExpireTime, hostId, (error, result) => {
            if (error || !result) {
              logger.error('Failed to set redis sequence key', {
                params: { deviceID: device, jobid }
              });
            }
          });
          if (this.isSocketAlive(info?.socket)) {
            // the device is connected to this server directly
            info.socket.send(messageToDevice);
          } else if (jobid !== '') {
            // do not send the 'job' message, increase attempts in broker instead
            reject(new Error('Socket Connection Error'));
          } else {
            // publish the message on the `dev:{machineId}` channel
            // another host starts listening to this channel when device is connected
            // the message will be sent to the device socket connection on that server
            this.redisClient.publish(`${deviceChannelPrefix}:${device}`, messageToDevice);
            logger.debug('Message published on devices channel', {
              params: { deviceID: device, sequenceKey, hostId }
            });
          }
        } else reject(new Error('Send General Error'));
      });
      return p;
    }

    const p = new Promise((resolve, reject) => {
      const info = this.devices.getDeviceInfo(device);
      if (!(org == null || (info?.org === org))) {
        return reject(new Error('Send General Error'));
      }

      const initialSocketAlive = this.isSocketAlive(info?.socket);
      if (!initialSocketAlive) {
        // Scoped journal hook preflight: do not invoke journal hook, allocate msgQueue,
        // or write Redis sequence key before direct socket is live.
        const preSocketErr = new Error('Socket Connection Error');
        preSocketErr.provenPreSocketBeforeJournal = true;
        return reject(preSocketErr);
      }

      const dispatchToTransport = () => {
        const currentInfo = this.devices.getDeviceInfo(device);
        if (!(org == null || (currentInfo?.org === org))) {
          return reject(new Error('Send General Error'));
        }
        const socketAlive = this.isSocketAlive(currentInfo?.socket);
        if (!socketAlive) {
          return reject(new Error('Socket Connection Error'));
        }

        const seq = this.msgSeq++;
        // this sequence key will be used for both websocket and redis messages
        const key = `${seq}:${getRandom(8)}`;
        const msgQ = this.msgQueue;

        // Increment seq and update queue with resolve function for this promise,
        // set timeout to clear when no response received
        const tohandle = setTimeout(() => {
          reject(new TypedError(ErrorTypes.TIMEOUT, 'Send Timeout'));
          // delete queue for this seq
          delete msgQ[key];
        }, timeout);
        msgQ[key] = {
          resolver: resolve,
          rejecter: reject,
          tohandle,
          validator: responseValidator,
          machineId: device
        };

        const messageToDevice = JSON.stringify({ seq: key, hostId, msg, jobid });

        // set the current host responsible for this websocket message
        // if the device will be reconnected to another host before receiving the socket response
        // it will be redirected to this host by sequenceKey
        const sequenceKey = `${sequencePrefix}:${key}`;
        this.redisClient.setex(sequenceKey, sequenceExpireTime, hostId, (error, result) => {
          if (error || !result) {
            logger.error('Failed to set redis sequence key', {
              params: { deviceID: device, jobid }
            });
          }
        });

        try {
          // the device is connected to this server directly
          currentInfo.socket.send(messageToDevice);
        } catch (sendErr) {
          clearTimeout(tohandle);
          delete msgQ[key];
          reject(sendErr);
        }
      };

      Promise.resolve()
        .then(() => beforeSocketSend({
          org,
          device,
          jobid,
          socketAlive: initialSocketAlive
        }))
        .then((decision) => {
          if (!decision || decision.allowed !== true) {
            const denyErr = new Error(
              'Pre-socket send gate denied dispatch without explicit allow'
            );
            denyErr.code = 'PRE_SOCKET_SEND_DENIED';
            denyErr.journalDenied = true;
            denyErr.ambiguous = true;
            denyErr.requiresSyncBarrier = true;
            denyErr.retrySafe = false;
            return reject(denyErr);
          }
          dispatchToTransport();
        })
        .catch((gateErr) => {
          reject(gateErr);
        });
    });
    return p;
  }
}
Connections.prototype.deviceSendMessage.supportsBeforeSocketSend = true;

var connections = null;
function getConnections () {
  if (connections) return connections;
  else {
    connections = new Connections();
    return connections;
  }
}
getConnections.classifyDeviceResponse = classifyDeviceResponse;
getConnections.resolveUpgradeMachineId = resolveUpgradeMachineId;
module.exports = getConnections;
