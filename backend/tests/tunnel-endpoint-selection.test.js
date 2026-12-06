const {
  isPrivateIPv4Uint32,
  normalizePrivateLanCidr,
  validateDirectLanTunnelSubnets,
  parseInterfaceIPv4,
  getSameReachableLanSubnet,
  shouldUsePrivateTunnelIps
} = require('../deviceLogic/tunnelEndpointSelection');

describe('tunnelEndpointSelection', () => {
  describe('normalizePrivateLanCidr & validateDirectLanTunnelSubnets', () => {
    it.each([
      '10.0.0.0/8',
      '10.20.30.0/24',
      '172.16.0.0/12',
      '172.31.255.0/24',
      '192.168.100.0/24',
      '192.168.100.0/29',
      '100.64.10.0/24'
    ])('accepts canonical private CIDR %s', (cidr) => {
      expect(normalizePrivateLanCidr(cidr)).toBe(cidr);
      expect(validateDirectLanTunnelSubnets([cidr])).toBe(true);
    });

    it.each([
      '0.0.0.0/0',
      '10.0.0.0/7',
      '192.0.0.0/8',
      '172.0.0.0/8',
      '192.168.100.1/24',
      '192.168.100.0/30',
      '192.168.100.0/31',
      '192.168.100.155/32',
      '198.51.100.0/24',
      '8.8.8.0/24',
      '127.0.0.0/8',
      '169.254.0.0/16',
      '224.0.0.0/24',
      ' 192.168.100.0/24',
      '192.168.100.0/24 ',
      '192.168.100.0/24/1',
      'not-a-cidr',
      '',
      null,
      123
    ])('rejects unsafe or invalid CIDR %p', (cidr) => {
      expect(normalizePrivateLanCidr(cidr)).toBeNull();
      expect(validateDirectLanTunnelSubnets([cidr])).toBe(false);
    });

    it('rejects duplicate entries and oversized allowlists', () => {
      expect(validateDirectLanTunnelSubnets(['192.168.100.0/24', '192.168.100.0/24'])).toBe(false);
      const tooMany = Array.from({ length: 65 }, (_, i) => `10.0.${i}.0/24`);
      expect(validateDirectLanTunnelSubnets(tooMany)).toBe(false);
      expect(validateDirectLanTunnelSubnets('192.168.100.0/24')).toBe(false);
      expect(validateDirectLanTunnelSubnets([])).toBe(true);
      expect(validateDirectLanTunnelSubnets(undefined)).toBe(true);
    });

    it('identifies private IPv4 integer boundaries accurately', () => {
      expect(isPrivateIPv4Uint32(0xc0a86401)).toBe(true); // 192.168.100.1
      expect(isPrivateIPv4Uint32(0x08080808)).toBe(false); // 8.8.8.8
      expect(isPrivateIPv4Uint32(0x7f000001)).toBe(false); // 127.0.0.1
      expect(isPrivateIPv4Uint32(0xa9fe0101)).toBe(false); // 169.254.1.1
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

    it('rejects network/broadcast host IPs, gateway collisions, and out-of-subnet gateways', () => {
      const base = { IPv4: '192.168.100.155', IPv4Mask: '24', gateway: '192.168.100.1' };
      expect(getSameReachableLanSubnet(
        base,
        { IPv4: '192.168.100.0', IPv4Mask: '24', gateway: '192.168.100.1' }
      )).toBeNull();
      expect(getSameReachableLanSubnet(
        base,
        { IPv4: '192.168.100.255', IPv4Mask: '24', gateway: '192.168.100.1' }
      )).toBeNull();
      expect(getSameReachableLanSubnet(
        base,
        { IPv4: '192.168.100.1', IPv4Mask: '24', gateway: '192.168.100.1' }
      )).toBeNull();
      expect(getSameReachableLanSubnet(
        { IPv4: '192.168.100.155', IPv4Mask: '24', gateway: '10.0.0.1' },
        { IPv4: '192.168.100.171', IPv4Mask: '24', gateway: '10.0.0.1' }
      )).toBeNull();
      expect(getSameReachableLanSubnet(
        { IPv4: '198.51.100.10', IPv4Mask: '24', gateway: '198.51.100.1' },
        { IPv4: '198.51.100.11', IPv4Mask: '24', gateway: '198.51.100.1' }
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

    it('fails closed when PublicIPs differ without explicit opt-in', () => {
      expect(shouldUsePrivateTunnelIps(x1, x4)).toBe(false);
      expect(shouldUsePrivateTunnelIps(x1, x4, { org: { directLanTunnelSubnets: [] } }))
        .toBe(false);
    });

    it('requires exact CIDR match in org.directLanTunnelSubnets (never supernet match)', () => {
      expect(shouldUsePrivateTunnelIps(x1, x4, {
        org: { directLanTunnelSubnets: ['192.168.0.0/16'] }
      })).toBe(false);

      expect(shouldUsePrivateTunnelIps(x1, x4, {
        org: { directLanTunnelSubnets: ['192.168.100.0/24'] }
      })).toBe(true);
    });

    it('supports explicit per-tunnel pair opt-in', () => {
      expect(shouldUsePrivateTunnelIps(x1, x4, {
        advancedOptions: { usePrivateEndpoints: true }
      })).toBe(true);
    });
  });

  describe('Mongoose schema validation for explicit opt-in fields', () => {
    it('validates directLanTunnelSubnets on Organization and usePrivateEndpoints on Tunnel', () => {
      const Organizations = require('../models/organizations');
      const Tunnels = require('../models/tunnels');
      const mongoose = require('mongoose');

      const validOrg = new Organizations({
        name: 'LabOrg',
        group: 'default',
        directLanTunnelSubnets: ['192.168.100.0/24']
      });
      expect(validOrg.validateSync()).toBeUndefined();

      const defaultOrg = new Organizations({ name: 'DefaultOrg', group: 'default' });
      expect(defaultOrg.directLanTunnelSubnets).toEqual([]);
      expect(defaultOrg.validateSync()).toBeUndefined();

      const badOrg = new Organizations({
        name: 'BadOrg',
        group: 'default',
        directLanTunnelSubnets: ['0.0.0.0/0']
      });
      expect(badOrg.validateSync().errors.directLanTunnelSubnets).toBeDefined();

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
