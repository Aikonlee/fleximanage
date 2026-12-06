// flexiWAN SD-WAN software - flexiEdge, flexiManage.
// For more information go to https://flexiwan.com
// Copyright (C) 2026  flexiWAN Ltd.

const net = require('net');

const MIN_PRIVATE_LAN_PREFIX = 8;
const MAX_PRIVATE_LAN_PREFIX = 29;
const MAX_DIRECT_LAN_SUBNETS = 64;

const ipv4ToUint32 = (ip) => {
  const parts = ip.split('.');
  return (
    ((Number(parts[0]) << 24) |
      (Number(parts[1]) << 16) |
      (Number(parts[2]) << 8) |
      Number(parts[3])) >>> 0
  );
};

const uint32ToIpv4 = (n) => {
  return [
    (n >>> 24) & 0xff,
    (n >>> 16) & 0xff,
    (n >>> 8) & 0xff,
    n & 0xff
  ].join('.');
};

const prefixToMaskUint32 = (prefix) => {
  if (prefix === 0) return 0;
  return (0xffffffff << (32 - prefix)) >>> 0;
};

const parsePrefix = (maskStr) => {
  const str = typeof maskStr === 'number' ? String(maskStr) : maskStr;
  if (typeof str !== 'string' || !/^\d{1,2}$/.test(str)) {
    return null;
  }
  const prefix = Number(str);
  if (!Number.isInteger(prefix) || prefix < MIN_PRIVATE_LAN_PREFIX ||
      prefix > MAX_PRIVATE_LAN_PREFIX) {
    return null;
  }
  return prefix;
};

/**
 * Returns true only for non-globally-routable private IPv4 ranges suitable for
 * NATed local LAN underlays (RFC 1918 and RFC 6598).
 * @param {number} ipInt unsigned 32-bit IPv4 integer
 * @returns {boolean}
 */
const isPrivateIPv4Uint32 = (ipInt) => {
  // 10.0.0.0/8 (RFC 1918)
  if (((ipInt & 0xff000000) >>> 0) === 0x0a000000) return true;
  // 172.16.0.0/12 (RFC 1918)
  if (((ipInt & 0xfff00000) >>> 0) === 0xac100000) return true;
  // 192.168.0.0/16 (RFC 1918)
  if (((ipInt & 0xffff0000) >>> 0) === 0xc0a80000) return true;
  // 100.64.0.0/10 (RFC 6598)
  if (((ipInt & 0xffc00000) >>> 0) === 0x64400000) return true;
  return false;
};

/**
 * Validates and returns a canonical private IPv4 CIDR (e.g. "192.168.100.0/24"),
 * or null if invalid, non-canonical, too broad/narrow, or outside private space.
 * @param {*} cidr
 * @returns {string|null}
 */
const normalizePrivateLanCidr = (cidr) => {
  if (typeof cidr !== 'string') return null;
  const parts = cidr.split('/');
  if (parts.length !== 2) return null;

  const [ip, maskStr] = parts;
  if (!net.isIPv4(ip)) return null;
  const prefix = parsePrefix(maskStr);
  if (prefix === null) return null;

  const ipInt = ipv4ToUint32(ip);
  const maskInt = prefixToMaskUint32(prefix);
  const networkInt = (ipInt & maskInt) >>> 0;
  const broadcastInt = (networkInt | (~maskInt >>> 0)) >>> 0;

  if (ipInt !== networkInt) return null;
  if (!isPrivateIPv4Uint32(networkInt) || !isPrivateIPv4Uint32(broadcastInt)) {
    return null;
  }

  return `${uint32ToIpv4(networkInt)}/${prefix}`;
};

/**
 * Schema validator for organization directLanTunnelSubnets allowlist.
 * @param {*} subnets
 * @returns {boolean}
 */
const validateDirectLanTunnelSubnets = (subnets) => {
  if (subnets === undefined || subnets === null) return true;
  if (!Array.isArray(subnets) || subnets.length > MAX_DIRECT_LAN_SUBNETS) {
    return false;
  }
  const seen = new Set();
  for (const entry of subnets) {
    const normalized = normalizePrivateLanCidr(entry);
    if (!normalized || normalized !== entry || seen.has(normalized)) {
      return false;
    }
    seen.add(normalized);
  }
  return true;
};

/**
 * Extracts and validates IPv4 host + prefix from either a DB interface
 * ({ IPv4, IPv4Mask }) or a transformed modifyDevice interface ({ addr }).
 * @param {object} ifc
 * @returns {object|null}
 */
const parseInterfaceIPv4 = (ifc) => {
  if (!ifc || typeof ifc !== 'object') return null;

  let ip = '';
  let maskStr = '';
  if (typeof ifc.IPv4 === 'string' && ifc.IPv4.length > 0) {
    ip = ifc.IPv4;
    maskStr = ifc.IPv4Mask;
  } else if (typeof ifc.addr === 'string' && ifc.addr.includes('/')) {
    const parts = ifc.addr.split('/');
    if (parts.length !== 2) return null;
    [ip, maskStr] = parts;
  } else {
    return null;
  }

  if (!net.isIPv4(ip)) return null;
  const prefix = parsePrefix(maskStr);
  if (prefix === null) return null;

  const ipInt = ipv4ToUint32(ip);
  const maskInt = prefixToMaskUint32(prefix);
  const networkInt = (ipInt & maskInt) >>> 0;
  const broadcastInt = (networkInt | (~maskInt >>> 0)) >>> 0;

  if (ipInt === networkInt || ipInt === broadcastInt) return null;

  return {
    ip,
    prefix,
    ipInt,
    maskInt,
    networkInt,
    broadcastInt,
    cidr: `${uint32ToIpv4(networkInt)}/${prefix}`
  };
};

/**
 * Verifies strict same-LAN invariants for two WAN interfaces:
 * - both have valid distinct usable host IPs in the exact same private IPv4 subnet
 * - both share the exact same prefix length (8..29)
 * - both share the exact same non-empty IPv4 gateway inside that subnet, distinct from both hosts
 * Returns the canonical shared subnet CIDR if all invariants hold, otherwise null.
 * @param {object} ifcA
 * @param {object} ifcB
 * @returns {string|null}
 */
const getSameReachableLanSubnet = (ifcA, ifcB) => {
  const parsedA = parseInterfaceIPv4(ifcA);
  const parsedB = parseInterfaceIPv4(ifcB);
  if (!parsedA || !parsedB) return null;

  if (parsedA.prefix !== parsedB.prefix || parsedA.networkInt !== parsedB.networkInt) {
    return null;
  }

  if (parsedA.ipInt === parsedB.ipInt) {
    return null;
  }

  if (!isPrivateIPv4Uint32(parsedA.networkInt) || !isPrivateIPv4Uint32(parsedA.broadcastInt)) {
    return null;
  }

  const gwA = ifcA.gateway;
  const gwB = ifcB.gateway;
  if (typeof gwA !== 'string' || typeof gwB !== 'string' || !gwA || gwA !== gwB) {
    return null;
  }
  if (!net.isIPv4(gwA)) return null;

  const gwInt = ipv4ToUint32(gwA);
  if (((gwInt & parsedA.maskInt) >>> 0) !== parsedA.networkInt) {
    return null;
  }
  if (gwInt === parsedA.networkInt || gwInt === parsedA.broadcastInt) {
    return null;
  }
  if (gwInt === parsedA.ipInt || gwInt === parsedB.ipInt) {
    return null;
  }

  return parsedA.cidr;
};

/**
 * Decides whether a device-to-device tunnel should target private IPv4 endpoints
 * (and default org vxlanPort) rather than PublicIP / STUN PublicPort.
 *
 * Fail-closed guarantee:
 * - Preserves existing behavior when either PublicIP is missing or both match.
 * - When PublicIPs differ, NEVER auto-selects private IPs without explicit opt-in
 *   (per-tunnel advancedOptions.usePrivateEndpoints === true OR exact CIDR match
 *   in org.directLanTunnelSubnets) AND strict same-LAN verification.
 *
 * @param {object} ifcA
 * @param {object} ifcB
 * @param {object} [options]
 * @param {object|null} [options.org]
 * @param {object|null} [options.advancedOptions]
 * @returns {boolean}
 */
const shouldUsePrivateTunnelIps = (ifcA, ifcB, { org = null, advancedOptions = null } = {}) => {
  if (!ifcA || !ifcB) return false;

  const pubA = ifcA.PublicIP || '';
  const pubB = ifcB.PublicIP || '';

  if (!pubA || !pubB) {
    return true;
  }

  if (pubA === pubB) {
    return true;
  }

  const pairOptIn = advancedOptions?.usePrivateEndpoints === true;
  const orgSubnets = Array.isArray(org?.directLanTunnelSubnets)
    ? org.directLanTunnelSubnets
    : [];

  if (!pairOptIn && orgSubnets.length === 0) {
    return false;
  }

  const sharedSubnet = getSameReachableLanSubnet(ifcA, ifcB);
  if (!sharedSubnet) {
    return false;
  }

  if (pairOptIn) {
    return true;
  }

  return orgSubnets.some(entry => normalizePrivateLanCidr(entry) === sharedSubnet);
};

module.exports = {
  isPrivateIPv4Uint32,
  normalizePrivateLanCidr,
  validateDirectLanTunnelSubnets,
  parseInterfaceIPv4,
  getSameReachableLanSubnet,
  shouldUsePrivateTunnelIps
};
