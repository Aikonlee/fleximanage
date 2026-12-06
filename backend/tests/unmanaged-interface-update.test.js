const { isUnmanagedInterfaceChange } = require('../services/unmanagedInterfaceUpdate');

describe('isUnmanagedInterfaceChange', () => {
  const orig = {
    isAssigned: false,
    deviceType: 'dpdk',
    IPv4: '192.168.1.1',
    IPv4Mask: '24',
    gateway: ''
  };

  test('detects a changed IP on an unassigned interface', () => {
    expect(isUnmanagedInterfaceChange(orig, { ...orig, IPv4: '192.168.4.1' })).toBe(true);
  });

  test('detects a changed mask on an unassigned interface', () => {
    expect(isUnmanagedInterfaceChange(orig, { ...orig, IPv4Mask: '25' })).toBe(true);
  });

  test('detects a changed gateway on an unassigned interface', () => {
    expect(isUnmanagedInterfaceChange(orig, { ...orig, gateway: '192.168.1.254' })).toBe(true);
  });

  test('ignores unchanged values on an unassigned interface', () => {
    expect(isUnmanagedInterfaceChange(orig, { ...orig, IPv4: '192.168.1.1' })).toBe(false);
  });

  test('does not flag assigned interfaces', () => {
    expect(isUnmanagedInterfaceChange(
      { ...orig, isAssigned: true },
      { ...orig, isAssigned: true, IPv4: '192.168.4.1' }
    )).toBe(false);
  });

  test('still allows unassigned LTE IP changes', () => {
    expect(isUnmanagedInterfaceChange(
      { ...orig, deviceType: 'lte' },
      { ...orig, deviceType: 'lte', IPv4: '10.0.0.2' }
    )).toBe(false);
  });
});
