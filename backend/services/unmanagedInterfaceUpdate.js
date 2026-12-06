'use strict';

/**
 * An interface that FlexiManage does not manage (isAssigned=false) is controlled
 * by the device itself. Changing its IP/gateway there must be rejected instead
 * of silently being dropped, otherwise the UI reports success and the value
 * appears unchanged after reload. LTE is the exception: its address can be
 * changed through the unassigned LTE configuration.
 */
function isUnmanagedInterfaceChange (origIntf, updIntf) {
  return Boolean(
    !updIntf.isAssigned && updIntf.deviceType !== 'lte' &&
    ((updIntf.IPv4 && updIntf.IPv4 !== origIntf.IPv4) ||
      (updIntf.IPv4Mask && updIntf.IPv4Mask !== origIntf.IPv4Mask) ||
      (updIntf.gateway && updIntf.gateway !== origIntf.gateway))
  );
}

module.exports = { isUnmanagedInterfaceChange };
