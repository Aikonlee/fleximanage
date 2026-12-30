import React from 'react';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import LinkMonitors from './LinkMonitors';
import api from '../services/api';

vi.mock('../services/api', () => ({
  default: { get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn() },
}));

vi.mock('../components/common/PermissionButton', async () => {
  const { Button } = await import('react-bootstrap');
  return {
    default: ({ permKey: _permKey, method: _method, ...props }) => <Button {...props} />,
  };
});

const monitor = { _id: 'm1', name: 'Gateway check', type: 'icmp' };
const device = {
  _id: 'd1',
  name: 'Branch Edge',
  isConnected: true,
  interfaces: [{ _id: 'i1', name: 'Primary WAN', devId: 'pci-1', linkMonitor: 'm1' }],
};
const withStats = (stats) => ({
  ...device,
  deviceStatus: { wan_monitoring: { 'pci-1': stats, 'pci-2': { rtt: 999 } } },
});

beforeEach(() => {
  vi.resetAllMocks();
  api.get.mockResolvedValueOnce({ data: [monitor] });
});

const renderPage = () => render(<MemoryRouter><LinkMonitors /></MemoryRouter>);

test('matches cached statistics to the bound interface by devId', async () => {
  api.get.mockResolvedValueOnce({ data: { devices: [
    withStats({ ifname: 'eth0', connected: true, rtt: 18, drop_rate: 1.5 }),
  ] } });
  renderPage();
  const table = within(await screen.findByRole('table', { name: 'Probe statistics' }));
  expect(screen.getAllByText('Gateway check')).toHaveLength(2);
  expect(table.getAllByRole('cell').map((cell) => cell.textContent)).toEqual([
    'Gateway check', 'Branch Edge', 'Primary WAN (eth0)', 'Yes', '18', '1.5',
  ]);
});

test('shows a muted message for a disconnected device without status', async () => {
  api.get.mockResolvedValueOnce({ data: [{ ...device, isConnected: false }] });
  renderPage();
  expect(await screen.findByText('No probe statistics reported yet.')).toBeInTheDocument();
  expect(screen.queryByText(/NaN|undefined/)).not.toBeInTheDocument();
});

test('preserves both zero measurements and a negative connection result', async () => {
  api.get.mockResolvedValueOnce({ data: [withStats({ rtt: 0, drop_rate: 0, connected: false })] });
  renderPage();
  expect(await screen.findAllByRole('cell', { name: '0' })).toHaveLength(2);
  expect(screen.getByText('No')).toBeInTheDocument();
});

test('keeps monitors and controls available when devices fail to load', async () => {
  api.get.mockRejectedValueOnce(new Error('offline'));
  renderPage();
  expect(await screen.findByText('Unable to load device probe statistics')).toBeInTheDocument();
  expect(screen.getByText('Gateway check')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: /New Link Monitor/ })).toBeEnabled();
  expect(api.post).not.toHaveBeenCalled();
  expect(api.put).not.toHaveBeenCalled();
  expect(api.delete).not.toHaveBeenCalled();
});

test('refreshes both endpoints and replaces the cached RTT', async () => {
  api.get.mockResolvedValueOnce({ data: [withStats({ rtt: 17 })] })
    .mockResolvedValueOnce({ data: [monitor] })
    .mockResolvedValueOnce({ data: { items: [withStats({ rtt: 23 })] } });
  renderPage();
  expect(await screen.findByText('17')).toBeInTheDocument();
  expect(screen.getAllByText('—')).toHaveLength(2);
  const refresh = screen.getByRole('button', { name: 'Refresh' });
  fireEvent.click(refresh);
  expect(refresh).toBeDisabled();
  expect(await screen.findByText('23')).toBeInTheDocument();
  expect(screen.queryByText('17')).not.toBeInTheDocument();
  expect(api.get.mock.calls).toEqual([
    ['/linkmonitors'], ['/devices?response=detailed'],
    ['/linkmonitors'], ['/devices?response=detailed'],
  ]);
});

test('distinguishes unbound interfaces from missing reports', async () => {
  api.get.mockResolvedValueOnce({ data: [{ ...device, interfaces: [{ linkMonitor: null }] }] });
  renderPage();
  expect(await screen.findByText('No interfaces are bound to a link monitor.')).toBeInTheDocument();
});
