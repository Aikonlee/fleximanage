const {
  isPrivateIPv4Uint32,
  parseInterfaceIPv4,
  getSameReachableLanSubnet,
  shouldUsePrivateTunnelIps
} = require('../deviceLogic/tunnelEndpointSelection');

describe('tunnelEndpointSelection', () => {
  describe('org-level CIDR feature removal', () => {
    it('does not expose org-level directLanTunnelSubnets schema or validator', () => {
      const Organizations = require('../models/organizations');
      const validators = require('../models/validators');
      const selection = require('../deviceLogic/tunnelEndpointSelection');

      expect(Organizations.schema.path('directLanTunnelSubnets')).toBeUndefined();
      expect(validators.validateDirectLanTunnelSubnets).toBeUndefined();
      expect(selection.validateDirectLanTunnelSubnets).toBeUndefined();
      expect(selection.normalizePrivateLanCidr).toBeUndefined();
    });
  });

  describe('isPrivateIPv4Uint32', () => {
    it('identifies private RFC1918 and RFC6598 IPv4 boundaries accurately', () => {
      expect(isPrivateIPv4Uint32(0x0a000001)).toBe(true); // 10.0.0.1
      expect(isPrivateIPv4Uint32(0xac100001)).toBe(true); // 172.16.0.1
      expect(isPrivateIPv4Uint32(0xac1ffffe)).toBe(true); // 172.31.255.254
      expect(isPrivateIPv4Uint32(0xc0a86401)).toBe(true); // 192.168.100.1
      expect(isPrivateIPv4Uint32(0x64400001)).toBe(true); // 100.64.0.1
      expect(isPrivateIPv4Uint32(0x08080808)).toBe(false); // 8.8.8.8
      expect(isPrivateIPv4Uint32(0x7f000001)).toBe(false); // 127.0.0.1
      expect(isPrivateIPv4Uint32(0xa9fe0101)).toBe(false); // 169.254.1.1
      expect(isPrivateIPv4Uint32(0xe0000001)).toBe(false); // 224.0.0.1
    });
  });

  describe('parseInterfaceIPv4 & getSameReachableLanSubnet', () => {
    it('supports both DB {IPv4, IPv4Mask} and modifyDevice {addr} interface formats', () => {
      const dbIfc = { IPv4: '192.168.100.155', IPv4Mask: '24', gateway: '192.168.100.1' };
      const modIfc = { addr: '192.168.100.171/24', gateway: '192.168.100.1' };

      expect(parseInterfaceIPv4(dbIfc).cidr).toBe('192.168.100.0/24');
      expect(parseInterfaceIPv4(modIfc).cidr).toBe('192.168.100.0/24');
      expect(getSameReachableLanSubnet(dbIfc, modIfc)).toBe('192.168.100.0/24');
    });

    it('rejects network/broadcast host IPs, gateway collisions, bad gateways, ' +
       'invalid masks, and non-private space', () => {
      const base = { IPv4: '192.168.100.155', IPv4Mask: '24', gateway: '192.168.100.1' };
      // Network and broadcast host IPs
      expect(getSameReachableLanSubnet(
        base,
        { IPv4: '192.168.100.0', IPv4Mask: '24', gateway: '192.168.100.1' }
      )).toBeNull();
      expect(getSameReachableLanSubnet(
        base,
        { IPv4: '192.168.100.255', IPv4Mask: '24', gateway: '192.168.100.1' }
      )).toBeNull();
      // Host collides with gateway
      expect(getSameReachableLanSubnet(
        base,
        { IPv4: '192.168.100.1', IPv4Mask: '24', gateway: '192.168.100.1' }
      )).toBeNull();
      // Identical host IP
      expect(getSameReachableLanSubnet(base, { ...base })).toBeNull();
      // Out-of-subnet gateway
      expect(getSameReachableLanSubnet(
        { IPv4: '192.168.100.155', IPv4Mask: '24', gateway: '10.0.0.1' },
        { IPv4: '192.168.100.171', IPv4Mask: '24', gateway: '10.0.0.1' }
      )).toBeNull();
      // Missing or mismatched gateway
      expect(getSameReachableLanSubnet(
        { IPv4: '192.168.100.155', IPv4Mask: '24', gateway: '' },
        { IPv4: '192.168.100.171', IPv4Mask: '24', gateway: '' }
      )).toBeNull();
      expect(getSameReachableLanSubnet(
        base,
        { IPv4: '192.168.100.171', IPv4Mask: '24', gateway: '192.168.100.254' }
      )).toBeNull();
      // Non-private subnet
      expect(getSameReachableLanSubnet(
        { IPv4: '198.51.100.10', IPv4Mask: '24', gateway: '198.51.100.1' },
        { IPv4: '198.51.100.11', IPv4Mask: '24', gateway: '198.51.100.1' }
      )).toBeNull();
      // Prefix outside 8..29
      expect(getSameReachableLanSubnet(
        { IPv4: '192.168.100.1', IPv4Mask: '30', gateway: '192.168.100.2' },
        { IPv4: '192.168.100.2', IPv4Mask: '30', gateway: '192.168.100.2' }
      )).toBeNull();
      expect(getSameReachableLanSubnet(
        { IPv4: '10.0.0.2', IPv4Mask: '7', gateway: '10.0.0.1' },
        { IPv4: '10.0.0.3', IPv4Mask: '7', gateway: '10.0.0.1' }
      )).toBeNull();
    });
  });

  describe('shouldUsePrivateTunnelIps', () => {
    const x1 = {
      IPv4: '192.168.100.155',
      IPv4Mask: '24',
      gateway: '192.168.100.1',
      PublicIP: '116.147.67.118'
    };
    const x4 = {
      IPv4: '192.168.100.171',
      IPv4Mask: '24',
      gateway: '192.168.100.1',
      PublicIP: '129.203.198.205'
    };

    it('preserves existing behavior when PublicIP is missing or identical', () => {
      expect(shouldUsePrivateTunnelIps(
        { IPv4: '192.0.2.1', PublicIP: '' },
        { IPv4: '192.0.2.2', PublicIP: '116.147.67.118' }
      )).toBe(true);
      expect(shouldUsePrivateTunnelIps(
        { IPv4: '192.168.100.155', PublicIP: '116.147.67.118' },
        { IPv4: '192.168.100.113', PublicIP: '116.147.67.118' }
      )).toBe(true);
    });

    it('fails closed when PublicIPs differ without explicit per-tunnel opt-in ' +
       '(even if org has legacy directLanTunnelSubnets)', () => {
      expect(shouldUsePrivateTunnelIps(x1, x4)).toBe(false);
      expect(shouldUsePrivateTunnelIps(x1, x4, {
        org: { directLanTunnelSubnets: ['192.168.100.0/24'] }
      })).toBe(false);
      expect(shouldUsePrivateTunnelIps(x1, x4, {
        org: { directLanTunnelSubnets: ['192.168.100.0/24'] },
        advancedOptions: { usePrivateEndpoints: false }
      })).toBe(false);
    });

    it('allows private endpoints ONLY with explicit per-tunnel ' +
       'advancedOptions.usePrivateEndpoints=true and strict invariants', () => {
      expect(shouldUsePrivateTunnelIps(x1, x4, {
        advancedOptions: { usePrivateEndpoints: true }
      })).toBe(true);

      // Fails closed if gateway differs even when opted in
      expect(shouldUsePrivateTunnelIps(
        x1,
        { ...x4, gateway: '192.168.100.254' },
        { advancedOptions: { usePrivateEndpoints: true } }
      )).toBe(false);
    });
  });

  describe('Mongoose schema validation for per-tunnel usePrivateEndpoints', () => {
    it('persists usePrivateEndpoints on Tunnel advancedOptions defaulting to false', () => {
      const Tunnels = require('../models/tunnels');
      const mongoose = require('mongoose');

      const tunnel = new Tunnels({
        org: new mongoose.Types.ObjectId(),
        advancedOptions: { usePrivateEndpoints: true }
      });
      expect(tunnel.advancedOptions.usePrivateEndpoints).toBe(true);
      expect(tunnel.validateSync()).toBeUndefined();

      const defaultTunnel = new Tunnels({
        org: new mongoose.Types.ObjectId(),
        advancedOptions: {}
      });
      expect(defaultTunnel.advancedOptions.usePrivateEndpoints).toBe(false);
    });
  });
});
