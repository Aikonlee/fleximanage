// @vitest-environment jsdom
import React from 'react';
import { beforeEach, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import api from '../services/api';
import { useAuth } from '../auth/AuthContext';
import AppStore from './AppStore';

vi.mock('../services/api', () => ({ default: { get: vi.fn(), put: vi.fn() } }));
vi.mock('../auth/AuthContext', () => ({ useAuth: vi.fn() }));
vi.mock('../components/common/PermissionButton', () => ({
  default: ({ children, disabled, onClick }) => <button disabled={disabled} onClick={onClick}>{children}</button>
}));

const app = {
  _id: 'nt', appStoreApp: { identifier: 'com.flexiwan.monitorntop', name: 'ntopng' },
  configuration: { serverPort: 3000, affinity: 2, adminPasswordConfigured: false }
};
const vpn = { _id: 'vpn', app: { name: 'VPN' }, appStoreApp: { identifier: 'com.flexiwan.remotevpn' } };
const path = '/appstore/purchased/nt';
const field = label => screen.getByLabelText(label);
const change = (label, value) => fireEvent.change(field(label), { target: { value } });
const save = () => fireEvent.click(screen.getByText('Save'));
const renderPage = () => render(<MemoryRouter><AppStore /></MemoryRouter>);

beforeEach(() => {
  vi.resetAllMocks();
  useAuth.mockReturnValue({ can: (key, method) => key === 'applications' && method === 'put' });
  api.get.mockResolvedValueOnce({ data: [] }).mockResolvedValueOnce({ data: [app, vpn] })
    .mockResolvedValue({});
  api.put.mockResolvedValue({ data: { ...app, configuration: {
    ...app.configuration, serverPort: 4000, adminPasswordConfigured: true
  } } });
});

async function openDialog() {
  renderPage();
  fireEvent.click(await screen.findByText('Configure'));
  await screen.findByText('Configure ntopng');
}

it('offers Configure only on ntopng', async () => {
  renderPage();
  const nt = await screen.findByText('ntopng');
  expect(within(nt.closest('.app-card')).getByText('Configure')).toBeTruthy();
  expect(within(screen.getByText('VPN').closest('.app-card')).queryByText('Configure')).toBeNull();
});

it('shows observed connectivity, application statuses and scalar monitoring values', async () => {
  api.get.mockResolvedValueOnce({ data: { devices: [
    { name: 'East', isConnected: true, applications: { status: 'running' },
      monitoring: { count: 0, active: true, nested: {}, list: [1] } },
    { name: 'West', isConnected: false, applications: [{ status: 'idle' }, { status: 'ready' }], monitoring: {} },
    { name: 'North' }
  ] } });
  await openDialog();
  await screen.findByText('East');
  expect(api.get).toHaveBeenCalledWith(path + '/status');
  const cells = name => within(screen.getByText(name).closest('tr')).getAllByRole('cell').map(c => c.textContent);
  expect(cells('East')).toEqual(['East', 'Yes', 'running', 'count: 0, active: true']);
  expect(cells('West')).toEqual(['West', 'No', 'idle, ready', '—']);
  expect(cells('North').slice(2)).toEqual(['—', '—']);
});

it('omits a blank password and refreshes the configured indicator', async () => {
  await openDialog();
  await screen.findByText('No devices have this application installed.');
  expect(field('Server port').value).toBe('3000');
  expect(screen.getByText('Admin password configured: No')).toBeTruthy();
  change('Server port', '4000');
  save();
  expect(api.put).toHaveBeenCalledWith(path, { serverPort: 4000, affinity: 2 });
  await screen.findByText(/Configuration saved. flexiManage will send/);
  expect(screen.getByText('Admin password configured: Yes')).toBeTruthy();
});

it('sends a new password and clears the field after saving', async () => {
  await openDialog();
  change('Admin password', 'new secret');
  save();
  expect(api.put).toHaveBeenCalledWith(path, { serverPort: 3000, affinity: 2, adminPassword: 'new secret' });
  await screen.findByText(/Configuration saved/);
  expect(field('Admin password').value).toBe('');
});

it.each([
  ['Server port', '0'], ['Server port', '70000'], ['Server port', 'abc'],
  ['Affinity', '-1'], ['Affinity', '1.5'], ['Affinity', '']
])('blocks invalid %s value "%s"', async (label, value) => {
  await openDialog();
  change(label, value);
  save();
  expect(screen.getByText(/must be an integer/)).toBeTruthy();
  expect(api.put).not.toHaveBeenCalled();
});

it('allows viewers to inspect configuration without editing', async () => {
  useAuth.mockReturnValue({ can: () => false });
  await openDialog();
  for (const label of ['Server port', 'Affinity', 'Admin password']) expect(field(label).disabled).toBe(true);
  expect(screen.queryByText('Save')).toBeNull();
});

it('keeps the form usable when status fails and displays server validation errors', async () => {
  api.get.mockRejectedValueOnce(new Error('offline'));
  api.put.mockRejectedValueOnce({ response: { data: { error: 'Port unavailable' } } });
  await openDialog();
  await screen.findByText('Device status unavailable');
  save();
  await screen.findByText('Port unavailable');
});
