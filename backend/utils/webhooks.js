/**
 * This module sends info to web hooks
 */
const dns = require('dns');
const http = require('http');
const https = require('https');
const net = require('net');
const fetch = require('fetch-with-proxy').default;
const logger = require('../logging/logging')({
  module: module.filename,
  type: 'req'
});

const blockedWebhookTargets = new net.BlockList();
blockedWebhookTargets.addSubnet('0.0.0.0', 8, 'ipv4');
blockedWebhookTargets.addSubnet('127.0.0.0', 8, 'ipv4');
blockedWebhookTargets.addSubnet('10.0.0.0', 8, 'ipv4');
blockedWebhookTargets.addSubnet('100.64.0.0', 10, 'ipv4');
blockedWebhookTargets.addSubnet('172.16.0.0', 12, 'ipv4');
blockedWebhookTargets.addSubnet('192.168.0.0', 16, 'ipv4');
blockedWebhookTargets.addSubnet('169.254.0.0', 16, 'ipv4');
blockedWebhookTargets.addSubnet('192.0.0.0', 24, 'ipv4');
blockedWebhookTargets.addSubnet('192.0.2.0', 24, 'ipv4');
blockedWebhookTargets.addSubnet('198.18.0.0', 15, 'ipv4');
blockedWebhookTargets.addSubnet('198.51.100.0', 24, 'ipv4');
blockedWebhookTargets.addSubnet('203.0.113.0', 24, 'ipv4');
blockedWebhookTargets.addSubnet('224.0.0.0', 4, 'ipv4');
blockedWebhookTargets.addSubnet('240.0.0.0', 4, 'ipv4');

// A mapped IPv6 rule also matches native IPv4 in Node's BlockList. Keep them separate.
const blockedIPv6 = new net.BlockList();
blockedIPv6.addSubnet('::', 96, 'ipv6');
blockedIPv6.addSubnet('::ffff:0:0', 96, 'ipv6');
blockedIPv6.addSubnet('64:ff9b::', 96, 'ipv6');
blockedIPv6.addSubnet('64:ff9b:1::', 48, 'ipv6');
blockedIPv6.addSubnet('2001::', 32, 'ipv6');
blockedIPv6.addSubnet('2001:db8::', 32, 'ipv6');
blockedIPv6.addSubnet('2002::', 16, 'ipv6');
blockedIPv6.addSubnet('fc00::', 7, 'ipv6');
blockedIPv6.addSubnet('fe80::', 10, 'ipv6');
blockedIPv6.addSubnet('fec0::', 10, 'ipv6');
blockedIPv6.addSubnet('ff00::', 8, 'ipv6');

const WEBHOOK_TARGET_ERROR =
  'Webhook URL must not target a loopback, link-local, or private network address';
const WEBHOOK_TIMEOUT_MS = 5000;
const WEBHOOK_MAX_RESPONSE_BYTES = 1024 * 1024; // 1MB response body cap

/**
 * Host or address portion of a webhook URL, hostname, or IP literal.
 * @param {string} value URL or hostname
 * @return {string} normalized host, or an empty string when it cannot be read
 */
function webhookHost (value) {
  if (value === null || value === undefined) return '';
  let host = String(value).trim().toLowerCase();
  if (!host) return '';
  if (host.includes('://')) {
    try {
      host = new URL(host).hostname;
    } catch (err) {
      return '';
    }
  }
  if (host.startsWith('[') && host.includes(']')) {
    host = host.slice(1, host.indexOf(']'));
  } else if (/^\d{1,3}(?:\.\d{1,3}){3}:\d+$/.test(host)) {
    host = host.slice(0, host.lastIndexOf(':'));
  }
  const zone = host.indexOf('%');
  if (zone !== -1) host = host.slice(0, zone);
  while (host.endsWith('.')) host = host.slice(0, -1);
  return host;
}

/**
 * True when the webhook URL or hostname is a blocked destination.
 * Literal addresses are rejected here. Names are resolved in sendToWebHook.
 * @param {string} urlOrHostname webhook URL, hostname, or IP
 * @return {boolean} true when the destination must be rejected
 */
function isBlockedWebhookTarget (urlOrHostname) {
  const host = webhookHost(urlOrHostname);
  if (!host) return false;
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  const family = net.isIP(host);
  if (family === 6) return blockedIPv6.check(host, 'ipv6');
  return family === 4 && blockedWebhookTargets.check(host, 'ipv4');
}

/**
 * DNS lookup that always returns the address already accepted by the guard.
 * @param {string} address validated IP
 * @return {Function} lookup(hostname, options, callback)
 */
function lookupPinnedTo (address) {
  const family = net.isIP(address) === 6 ? 6 : 4;
  return (hostname, options, callback) => {
    if (typeof options === 'function') {
      callback = options;
      options = {};
    }
    if (options && options.all) {
      callback(null, [{ address, family }]);
      return;
    }
    callback(null, address, family);
  };
}

function agentPinnedTo (url, address) {
  const Agent = String(url).startsWith('https:') ? https.Agent : http.Agent;
  return new Agent({ lookup: lookupPinnedTo(address) });
}

function forbiddenWebhookError (detail) {
  const error = new Error(detail ? `${WEBHOOK_TARGET_ERROR}: ${detail}` : WEBHOOK_TARGET_ERROR);
  error.code = 'WEBHOOK_TARGET_FORBIDDEN';
  return error;
}

/**
 * Reject loopback, link-local (including cloud metadata), and RFC1918 targets
 * before any outbound request. Hostnames are resolved with dns.promises.lookup.
 * @param {string} url destination passed to sendToWebHook
 * @return {Promise<string|null>} address to pin into the fetch lookup, or null for an IP literal
 */
async function assertWebhookTargetAllowed (url) {
  if (isBlockedWebhookTarget(url)) {
    throw forbiddenWebhookError(webhookHost(url) || url);
  }

  let parsedUrl;
  let host;
  try {
    parsedUrl = new URL(url);
    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
      throw new Error('Unsupported protocol');
    }
    host = webhookHost(parsedUrl.href);
  } catch (err) {
    const error = new Error('Invalid webhook URL');
    error.code = 'WEBHOOK_TARGET_FORBIDDEN';
    throw error;
  }
  if (!host || net.isIP(host)) return null;

  let records;
  try {
    records = await dns.promises.lookup(host, { all: true, verbatim: true });
  } catch (err) {
    const error = new Error(`Webhook target "${host}" could not be resolved`);
    error.code = 'WEBHOOK_TARGET_UNRESOLVED';
    throw error;
  }

  const list = Array.isArray(records) ? records : [records];
  let pinned = null;
  for (const record of list) {
    const address = typeof record === 'string' ? record : record && record.address;
    if (!address) continue;
    if (isBlockedWebhookTarget(address)) {
      throw forbiddenWebhookError(`${host} resolves to ${address}`);
    }
    if (!pinned) pinned = address;
  }
  return pinned;
}

class WebHooks {
  constructor () {
    this.sendToWebHook = this.sendToWebHook.bind(this);
  }

  /**
     * Sends a POST request to web hooks.
     * @async
     * @param  {string}         url     url to send the message to
     * @param  {Object}         message JSON object to send in body
     * @param  {string}         secret  secret key to send in the message (secret field)
     * @param  {string}         msgTitle A string describing the type of the message,
     * such as notification, user invitation, etc.
     * @return {boolean|Object}         false if send failed, response object otherwise
     */
  async sendToWebHook (url, message, secret = null, msgTitle = null) {
    // For an empty url (development), return true
    if (url === '') return Promise.resolve(true);
    let pinnedAddress = null;
    try {
      pinnedAddress = await assertWebhookTargetAllowed(url);
    } catch (error) {
      // Configuration-time checks stay strict. A delivery that cannot resolve
      // the name is a background failure: log it and skip the request.
      if (error.code === 'WEBHOOK_TARGET_UNRESOLVED') {
        logger.error('Webhook delivery skipped because the target domain did not resolve', {
          params: { url, error: error.message }
        });
        return false;
      }
      logger.error('Rejected webhook target', {
        params: { url, error: error.message }
      });
      throw error;
    }
    let messageObject;

    // Check if the URL belongs to Slack or MS Teams
    if (url.includes('hooks.slack.com')) {
      // Format the message for Slack
      let formattedMsgForSlack = Object.keys(message).map(
        key => `${key}: ${message[key]}`).join('\n');
      if (msgTitle) {
        formattedMsgForSlack = `*${msgTitle}*\n` + formattedMsgForSlack;
      }
      messageObject = { text: formattedMsgForSlack };
    // TODO identify MS teams in a more specific way since this check is not specific enough
    } else if (url.includes('.office.com')) {
      // Format the message for MS teams
      let formattedMsgForTeams = Object.keys(message).map(
        key => `${key}: ${message[key]}`).join('<br>');
      if (msgTitle) {
        formattedMsgForTeams = `**${msgTitle}**<br>${formattedMsgForTeams}`;
      }
      messageObject = {
        '@type': 'MessageCard',
        '@context': 'http://schema.org/extensions',
        summary: msgTitle || 'FlexiWAN message',
        sections: [{ text: formattedMsgForTeams }]
      };
    } else {
      if (msgTitle) {
        message = { subject: msgTitle, ...message };
      }
      messageObject = message;
    }

    messageObject = { ...messageObject, ...(secret && { secret }) };
    const data = JSON.stringify(messageObject);

    const headers = {
      'Content-Type': 'application/json',
      'Content-Length': data.length,
      'User-Agent': 'flexiWAN webhook plugin'
    };

    const fetchOptions = {
      method: 'POST',
      headers,
      body: data,
      redirect: 'error',
      signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
      size: WEBHOOK_MAX_RESPONSE_BYTES
    };
    if (pinnedAddress) fetchOptions.agent = agentPinnedTo(url, pinnedAddress);

    return fetch(url, fetchOptions)
      .then(response => {
        if (response && response.status >= 300 && response.status < 400) {
          throw new Error(`Webhook redirect responses are not allowed (HTTP ${response.status})`);
        }
        const contentLength = response?.headers && typeof response.headers.get === 'function'
          ? Number(response.headers.get('content-length'))
          : NaN;
        if (Number.isFinite(contentLength) && contentLength > WEBHOOK_MAX_RESPONSE_BYTES) {
          if (response.body && typeof response.body.destroy === 'function') {
            response.body.destroy();
          } else if (response.body && typeof response.body.cancel === 'function') {
            Promise.resolve(response.body.cancel()).catch(() => {});
          }
          throw new Error(
            `Webhook response exceeds maximum allowed size (${WEBHOOK_MAX_RESPONSE_BYTES} bytes)`
          );
        }
        return response.json()
          .then(json => {
            response.message = json;
            return response;
          },
          error => {
            throw error;
          });
      },
      error => {
        throw error;
      })
      .then(response => {
        if (response.ok) {
          // Success handling
          if (response.message === 1 || response.message.status === 'success') return true;
          return false;
        } else return false;
      })
      .catch((error) => {
        logger.error('Failed to send webhook', { params: { url, error } });
        // General error handling
        return false;
      });
  }
}

let webHooksHandler = null;
function webHooks (secretKey) {
  if (webHooksHandler) return webHooksHandler;
  webHooksHandler = new WebHooks();
  return webHooksHandler;
}
webHooks.isBlockedWebhookTarget = isBlockedWebhookTarget;
webHooks.lookupPinnedTo = lookupPinnedTo;
webHooks.WEBHOOK_TIMEOUT_MS = WEBHOOK_TIMEOUT_MS;
webHooks.WEBHOOK_MAX_RESPONSE_BYTES = WEBHOOK_MAX_RESPONSE_BYTES;
module.exports = webHooks;
