import React from 'react';
import { render, screen } from '@testing-library/react';
import DeviceStatusPanels from './DeviceStatusPanels';

function renderNeighbors(bgpStatus) {
  render(
    <DeviceStatusPanels
      activeTab="status"
      currentSubTab="bgp-neighbors"
      bgpStatus={bgpStatus}
      device={{}}
      routingTable={{}}
      statistics={{}}
      statusLoading={false}
      vrrpStatus={{}}
    />
  );
}

describe('BGP neighbors', () => {
  test('prefers live peers and preserves zero prefix counts', () => {
    renderNeighbors({
      status: {
        neighbors: ['legacy'],
        peers: {
          '192.0.2.1': { remoteAs: 65001, state: 'Established', peerUptime: '01:23:45', pfxRcd: 0, pfxSnt: 5 },
        },
      },
    });
    expect(screen.getByRole('row', { name: '1 192.0.2.1 65001 Established 01:23:45 0/5' })).toBeInTheDocument();
    expect(screen.queryByText('legacy')).not.toBeInTheDocument();
  });

  test('uses peerState and marks missing values', () => {
    renderNeighbors({ status: { peers: { '192.0.2.2': { peerState: 'Idle' } } } });
    expect(screen.getByRole('row', { name: '1 192.0.2.2 — Idle — —' })).toBeInTheDocument();
  });

  test('shows legacy neighbors when peers is empty', () => {
    renderNeighbors({ status: { peers: {}, neighbors: ['192.0.2.3'] } });
    expect(screen.getAllByRole('columnheader')).toHaveLength(2);
    expect(screen.getByRole('row', { name: '1 192.0.2.3' })).toBeInTheDocument();
  });

  test('includes device status when BGP status is missing', () => {
    renderNeighbors({ deviceStatus: 'unknown' });
    expect(screen.getByText('No live BGP neighbor data available (device status: unknown).')).toBeInTheDocument();
  });
});
