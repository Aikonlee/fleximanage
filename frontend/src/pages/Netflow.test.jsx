// @vitest-environment jsdom
import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import api from '../services/api';
import { useAuth } from '../auth/AuthContext';
import Netflow from './Netflow';

vi.mock('../services/api', () => ({ default: { get: vi.fn(), put: vi.fn() } }));
vi.mock('../auth/AuthContext', () => ({ useAuth: vi.fn() }));

const settings = {
  enabled: false, collectorIp: '192.0.2.1', collectorPort: 2055, version: 9,
  revision: 3, state: 'disabled', appliedRevision: 2, errorCode: null
};
const flow = {
  id: 'flow-1', receivedAt: '2026-01-01T10:00:00.000Z', version: 9, srcIp: '192.0.2.2',
  dstIp: '198.51.100.2', srcPort: 1234, dstPort: 443, protocol: 6, bytes: 800, packets: 4
};

function configureApi({ settingsResponse = settings, flows = { items: [flow], nextCursor: null }, saveError } = {}) {
  api.get.mockImplementation(url => {
    if (url === '/devices?response=detailed') return Promise.resolve({ data: [{ _id: 'device-1', name: 'Router 1' }] });
    if (url.endsWith('/settings')) {
      return settingsResponse instanceof Error ? Promise.reject(settingsResponse) : Promise.resolve({ data: settingsResponse });
    }
    if (url.endsWith('/flows')) return Promise.resolve({ data: flows });
    return Promise.reject(new Error(`Unexpected GET ${url}`));
  });
  api.put.mockImplementation(() => saveError ? Promise.reject(saveError) : Promise.resolve({ data: settings }));
}

function renderPage() {
  return render(<MemoryRouter><Netflow /></MemoryRouter>);
}

function settingsError(status, code) {
  const error = new Error(code);
  error.response = { status, data: { errorCode: code } };
  return error;
}

describe('Netflow page', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useAuth.mockReturnValue({ can: (_key, method) => method === 'get' || method === 'put' });
    configureApi();
  });

  it('renders settings summary and flow rows', async () => {
    renderPage();
    expect(await screen.findByText('disabled')).toBeInTheDocument();
    expect(await screen.findByText('192.0.2.2:1234')).toBeInTheDocument();
    expect(screen.getByText('198.51.100.2:443')).toBeInTheDocument();
    expect(screen.getByText('800')).toBeInTheDocument();
  });

  it('is read-only for a viewer', async () => {
    useAuth.mockReturnValue({ can: (_key, method) => method === 'get' });
    renderPage();
    const save = await screen.findByRole('button', { name: 'Save' });
    expect(save).toBeDisabled();
    fireEvent.click(save);
    expect(api.put).not.toHaveBeenCalled();
  });

  it('loads more flows with the cursor and appends the next page', async () => {
    api.get.mockImplementation(url => {
      if (url === '/devices?response=detailed') return Promise.resolve({ data: [{ id: 'device-1' }] });
      if (url.endsWith('/settings')) return Promise.resolve({ data: settings });
      if (url.endsWith('/flows')) {
        const cursor = api.get.mock.calls.filter(([calledUrl]) => calledUrl.endsWith('/flows')).length;
        return Promise.resolve({ data: cursor === 1
          ? { items: [flow], nextCursor: 'opaque-next' }
          : { items: [{ ...flow, id: 'flow-2', srcIp: '192.0.2.3' }], nextCursor: null } });
      }
      return Promise.reject(new Error('Unexpected request'));
    });
    renderPage();
    await screen.findByText('disabled');
    await waitFor(() => expect(api.get).toHaveBeenCalledWith(
      '/netflow/devices/device-1/flows', expect.anything()
    ));
    const more = await screen.findByRole('button', { name: 'Load more' });
    fireEvent.click(more);
    expect(await screen.findByText('192.0.2.3:1234')).toBeInTheDocument();
    expect(api.get).toHaveBeenLastCalledWith('/netflow/devices/device-1/flows', expect.objectContaining({
      params: expect.objectContaining({ cursor: 'opaque-next' })
    }));
    expect(screen.getAllByRole('row')).toHaveLength(3);
    expect(screen.queryByRole('button', { name: 'Load more' })).not.toBeInTheDocument();
  });

  it('validates ranges and sends valid bounds in ISO millisecond UTC format', async () => {
    renderPage();
    await screen.findByText('disabled');
    await waitFor(() => expect(api.get).toHaveBeenCalledWith(
      '/netflow/devices/device-1/flows', expect.anything()
    ));
    api.get.mockClear();
    const from = screen.getByLabelText('From');
    const to = screen.getByLabelText('To');
    fireEvent.change(from, { target: { value: '2026-01-02T10:00' } });
    fireEvent.change(to, { target: { value: '2026-01-02T10:00' } });
    fireEvent.click(screen.getByRole('button', { name: 'Load / Refresh' }));
    expect(await screen.findByText(/Choose a valid time range/)).toBeInTheDocument();
    expect(api.get).not.toHaveBeenCalledWith(expect.stringMatching(/\/flows$/), expect.anything());
    fireEvent.change(to, { target: { value: '2026-01-02T11:00' } });
    fireEvent.click(screen.getByRole('button', { name: 'Load / Refresh' }));
    await waitFor(() => expect(api.get).toHaveBeenCalledWith(
      '/netflow/devices/device-1/flows',
      { params: { from: '2026-01-02T10:00:00.000Z', to: '2026-01-02T11:00:00.000Z', limit: 100 } }
    ));
    fireEvent.change(to, { target: { value: '2026-01-03T11:00' } });
    fireEvent.click(screen.getByRole('button', { name: 'Load / Refresh' }));
    expect(await screen.findByText(/Choose a valid time range/)).toBeInTheDocument();
    expect(api.get.mock.calls.filter(([url]) => url.endsWith('/flows'))).toHaveLength(1);
  });

  it('reloads settings and warns when the revision conflicts', async () => {
    configureApi({ saveError: settingsError(409, 'REVISION_CONFLICT') });
    renderPage();
    await screen.findByText('disabled');
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText(/Settings changed since they were loaded/)).toBeInTheDocument();
    expect(api.get.mock.calls.filter(([url]) => url.endsWith('/settings'))).toHaveLength(2);
  });

  it('shows the server-disabled info state instead of the form on 404', async () => {
    configureApi({ settingsResponse: settingsError(404, 'NOT_FOUND') });
    renderPage();
    expect(await screen.findByText('NetFlow export is disabled on this server.')).toBeInTheDocument();
    expect(screen.queryByLabelText('Enable export')).not.toBeInTheDocument();
  });
});
