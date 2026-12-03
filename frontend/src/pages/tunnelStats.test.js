import { describe, expect, it } from 'vitest';
import { getTunnelStats } from './tunnelStats';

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
