'use strict';

/**
 * Aggregate per-interface device rates into the pps/bps shape consumed by the
 * device list UI. `ifStats` is the map maintained by the device status
 * processor: keyed by interface name, with rx/tx bps and pps counters.
 */
function aggregateDeviceStats (ifStats = {}) {
  const stats = {
    pps: { rx: 0, tx: 0 },
    bps: { rx: 0, tx: 0 }
  };
  for (const ifc of Object.values(ifStats)) {
    stats.pps.rx += Number(ifc.rx_pps) || 0;
    stats.pps.tx += Number(ifc.tx_pps) || 0;
    stats.bps.rx += Number(ifc.rx_bps) || 0;
    stats.bps.tx += Number(ifc.tx_bps) || 0;
  }
  return stats;
}

module.exports = { aggregateDeviceStats };
