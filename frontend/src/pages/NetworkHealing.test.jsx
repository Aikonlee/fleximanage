import React from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import api from '../services/api';
import NetworkHealing from './NetworkHealing';

vi.mock('../services/api', () => ({ default: { get: vi.fn() } }));

function respond(tunnels, devices = []) {
  api.get.mockImplementation(async path => ({ data: path === '/tunnels' ? tunnels : devices }));
}

const show = () => render(<MemoryRouter><NetworkHealing /></MemoryRouter>);
const count = (label, value) => within(screen.getByText(label, { selector: '.card-body > div' }).parentElement).getByText(String(value));

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

it('reports observed status, resolves endpoints and links to related pages', async () => {
  respond([
    { num: 7, deviceA: 'a', deviceB: { _id: 'b' }, tunnelStatus: 'Pending', isActive: true, pendingReason: 'WAN down' },
    { name: 'Healthy', isActive: true },
    { name: 'Offline', deviceA: 'unknown', isActive: false }
  ], [{ id: 'a', name: 'Office' }, { _id: 'b', hostname: 'Branch' }]);
  show();
  screen.getByRole('status');
  await screen.findByText('WAN down');
  expect(api.get).toHaveBeenCalledWith('/tunnels');
  expect(api.get).toHaveBeenCalledWith('/devices?response=detailed');
  screen.getByText('Tunnel self-healing is automatic. This page reports observed pending/self-healing tunnels; it does not configure an AI model or healing policy.');
  for (const [name, path] of [['Open Tunnels', '/tunnels'], ['Open Devices', '/devices'], ['#7', '/tunnels']]) {
    expect(screen.getByRole('link', { name }).getAttribute('href')).toBe(path);
  }
  count('Total', 3);
  count('Connected', 1);
  count('Pending', 1);
  count('Not connected', 2);
  const table = within(screen.getByRole('table'));
  for (const text of ['Office', 'Branch', 'Pending', 'Inactive', 'unknown', '-', 'No reason reported']) {
    table.getByText(text);
  }
  expect(table.queryByText('Healthy')).toBeNull();
});

it('includes a connected tunnel flagged as pending', async () => {
  respond([{ name: 'East', isActive: true, isPending: true }]);
  show();
  const table = within(await screen.findByRole('table'));
  table.getByText('East');
  table.getByText('Connected');
  table.getByText('Pending');
  count('Pending', 1);
  count('Not connected', 0);
});

it('retries a failed request and shows the empty state', async () => {
  respond([]);
  api.get.mockRejectedValueOnce(new Error('Unavailable'));
  show();
  await screen.findByText(/Unable to load network healing status/);
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  await screen.findByText('No tunnels currently need attention.');
  count('Total', 0);
  expect(api.get).toHaveBeenCalledTimes(4);
});

it('refreshes the list when a tunnel connects', async () => {
  respond([{ num: 1, tunnelStatus: 'Disconnected' }]);
  show();
  await screen.findByText('Disconnected');
  respond([{ num: 1, tunnelStatus: 'Connected' }]);
  fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
  await screen.findByText('No tunnels currently need attention.');
  expect(screen.queryByRole('table')).toBeNull();
  count('Connected', 1);
});
