'use strict';

const { aggregateDeviceStats } = require('../deviceStats');

test('aggregates per-interface pps and bps', () => {
  const stats = aggregateDeviceStats({
    wan: { rx_pps: 10, tx_pps: 20, rx_bps: 1000, tx_bps: 2000 },
    lan: { rx_pps: 5, tx_pps: 7, rx_bps: 500, tx_bps: 700 }
  });
  expect(stats).toEqual({
    pps: { rx: 15, tx: 27 },
    bps: { rx: 1500, tx: 2700 }
  });
});

test('returns zero totals for empty or missing stats', () => {
  expect(aggregateDeviceStats()).toEqual({
    pps: { rx: 0, tx: 0 },
    bps: { rx: 0, tx: 0 }
  });
  expect(aggregateDeviceStats({})).toEqual({
    pps: { rx: 0, tx: 0 },
    bps: { rx: 0, tx: 0 }
  });
});

test('ignores malformed interface entries', () => {
  const stats = aggregateDeviceStats({
    wan: { rx_pps: '10', tx_pps: null, rx_bps: undefined, tx_bps: 2000 }
  });
  expect(stats).toEqual({
    pps: { rx: 10, tx: 0 },
    bps: { rx: 0, tx: 2000 }
  });
});
