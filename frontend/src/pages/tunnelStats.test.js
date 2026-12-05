import { describe, expect, it } from 'vitest';
import { getTunnelLiveStats, getTunnelStats } from './tunnelStats';

describe('getTunnelStats', () => {
  it('counts connected tunnels by status regardless of whether they are enabled', () => {
    const tunnels = [
      { tunnelStatus: 'Connected', isActive: false },
      { tunnelStatus: 'Not Connected', isActive: true },
      { tunnelStatus: 'Not Connected', isActive: true }
    ];

    expect(getTunnelStats(tunnels)).toEqual({ total: 3, connected: 1, disconnected: 2 });
  });

  it('counts a missing tunnel status as disconnected', () => {
    expect(getTunnelStats([{ isActive: true }])).toEqual({ total: 1, connected: 0, disconnected: 1 });
  });

  it('counts pending and N/A tunnels as disconnected', () => {
    const tunnels = [{ tunnelStatus: 'Pending' }, { tunnelStatus: 'N/A' }];

    expect(getTunnelStats(tunnels)).toEqual({ total: 2, connected: 0, disconnected: 2 });
  });

  it('returns zero counts for an empty array', () => {
    expect(getTunnelStats([])).toEqual({ total: 0, connected: 0, disconnected: 0 });
  });
});

describe('getTunnelLiveStats', () => {
  it('prefers device A values when both devices report valid metrics', () => {
    expect(getTunnelLiveStats({
      tunnelStatusA: { rtt: 2.7116, drop_rate: 1.5 },
      tunnelStatusB: { rtt: 3, drop_rate: 2 }
    })).toEqual({ latency: 2.7116, dropRate: 1.5 });
  });

  it('falls back to device B for invalid device A metrics', () => {
    expect(getTunnelLiveStats({
      tunnelStatusA: { rtt: Infinity, drop_rate: -1 },
      tunnelStatusB: { rtt: 3, drop_rate: 2 }
    })).toEqual({ latency: 3, dropRate: 2 });
  });

  it('falls back independently for a zero RTT and preserves a zero drop rate', () => {
    expect(getTunnelLiveStats({
      tunnelStatusA: { rtt: 0, drop_rate: 0 },
      tunnelStatusB: { rtt: 3, drop_rate: 2 }
    })).toEqual({ latency: 3, dropRate: 0 });
  });

  it('returns undefined for a zero RTT when the peer status is empty', () => {
    expect(getTunnelLiveStats({
      tunnelStatusA: { rtt: 0, drop_rate: 0 },
      tunnelStatusB: {}
    })).toEqual({ latency: undefined, dropRate: 0 });
  });

  it('returns undefined for both metrics when statuses are missing', () => {
    expect(getTunnelLiveStats({})).toEqual({ latency: undefined, dropRate: undefined });
  });
});
