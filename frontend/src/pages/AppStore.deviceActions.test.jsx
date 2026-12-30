// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import api from '../services/api';
import { useAuth } from '../auth/AuthContext';
import AppStore from './AppStore';

vi.mock('../services/api', () => ({ default: { get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn() } }));
vi.mock('../auth/AuthContext', () => ({ useAuth: vi.fn() }));
vi.mock('../components/common/PermissionButton', () => ({
  default: ({ children, disabled, onClick }) => <button disabled={disabled} onClick={onClick}>{children}</button>
}));

const app = { _id: 'nt', appStoreApp: { identifier: 'com.flexiwan.monitorntop', name: 'ntopng' } };
const path = '/appstore/purchased/nt';
const deviceId = 'a'.repeat(24);
const east = {
  _id: deviceId, name: 'East', applications: [{ app: 'vpn' }],
  interfaces: [{ name: 'eth0', devId: 'pci:01' }, { name: 'eth1', devId: 'pci:02' }]
};
const west = {
  _id: 'b'.repeat(24), name: 'West', isConnected: true,
  applications: [{ app: { _id: 'nt' }, status: 'running' }]
};
const north = { _id: 'c'.repeat(24), name: 'North', applications: [{ app: 'nt', status: 'idle' }] };
const renderPage = () => render(<MemoryRouter><AppStore /></MemoryRouter>);
const click = async label => fireEvent.click(await screen.findByText(label));

beforeEach(() => {
  vi.resetAllMocks();
  useAuth.mockReturnValue({ can: (key, method) => key === 'applications' && method === 'post' });
  api.get.mockImplementation(async url => {
    if (url === '/appstore') return { data: [] };
    if (url === '/appstore/purchased') return { data: [app] };
    if (url === '/devices?response=detailed') return { data: [east, west, north] };
    if (url === path + '/status') return { data: { devices: [{ name: 'Updated device' }] } };
    throw new Error(url);
  });
  api.post.mockResolvedValue({ status: 202 });
});
afterEach(() => vi.restoreAllMocks());

async function openInstall() {
  renderPage();
  await click('Install on device');
  await screen.findByRole('option', { name: 'East' });
  fireEvent.change(screen.getByLabelText('Device'), { target: { value: deviceId } });
}

async function checkRefresh() {
  await screen.findByText('Updated device');
  expect(api.get.mock.calls.filter(([url]) => url === '/appstore/purchased')).toHaveLength(2);
  expect(api.get).toHaveBeenCalledWith(path + '/status');
}

it('queues one install with selected interface IDs and refreshes purchased apps and status', async () => {
  await openInstall();
  await click('eth0 (pci:01)');
  await click('eth1 (pci:02)');
  await click('Install');
  await screen.findByText('Install job queued.');
  expect(api.post).toHaveBeenCalledTimes(1);
  expect(api.post).toHaveBeenCalledWith(path + '/action', {
    action: 'install', params: { deviceId, interfaces: ['pci:01', 'pci:02'] }
  });
  await checkRefresh();
});

it('requires an interface and clears selections when switching devices', async () => {
  await openInstall();
  await click('eth0 (pci:01)');
  fireEvent.change(screen.getByLabelText('Device'), { target: { value: west._id } });
  await click('Install');
  await screen.findByText('Select at least one interface.');
  fireEvent.change(screen.getByLabelText('Device'), { target: { value: '' } });
  await click('Install');
  await screen.findByText('Select a device.');
  expect(api.post).not.toHaveBeenCalled();
});

it('shows an install conflict without reporting success', async () => {
  const error = 'Application is already installed on this device';
  api.post.mockRejectedValueOnce({ response: { status: 409, data: { error } } });
  await openInstall();
  await click('eth0 (pci:01)');
  await click('Install');
  await screen.findByText(error);
  expect(screen.queryByText(/job queued/)).toBeNull();
});

it('lists matching devices only and confirms removal using the device ID', async () => {
  vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true);
  renderPage();
  await click('Remove from device');
  const table = within(await screen.findByRole('table'));
  expect(table.queryByText('East')).toBeNull();
  expect(table.getByText('North')).toBeTruthy();
  const row = within(table.getByText('West').closest('tr'));
  expect(row.getByText('Yes')).toBeTruthy();
  expect(row.getByText('running')).toBeTruthy();
  fireEvent.click(row.getByText('Remove'));
  expect(api.post).not.toHaveBeenCalled();
  fireEvent.click(row.getByText('Remove'));
  await screen.findByText('Uninstall job queued.');
  expect(api.post).toHaveBeenCalledTimes(1);
  expect(api.post).toHaveBeenCalledWith(path + '/action', {
    action: 'uninstall', params: { deviceId: west._id }
  });
  await checkRefresh();
});

it('shows an empty removal list when no devices match', async () => {
  renderPage();
  const button = await screen.findByText('Remove from device');
  api.get.mockResolvedValueOnce({ data: [east] });
  fireEvent.click(button);
  await screen.findByText('No devices have this application installed.');
});

it('hides both actions for viewers', async () => {
  useAuth.mockReturnValue({ can: () => false });
  renderPage();
  await screen.findByText('Configure');
  expect(screen.queryByText('Install on device')).toBeNull();
  expect(screen.queryByText('Remove from device')).toBeNull();
  expect(api.post).not.toHaveBeenCalled();
});

it('reports device list errors', async () => {
  renderPage();
  const button = await screen.findByText('Install on device');
  api.get.mockRejectedValueOnce(new Error('Devices unavailable'));
  fireEvent.click(button);
  await screen.findByText('Devices unavailable');
  expect(api.post).not.toHaveBeenCalled();
});
