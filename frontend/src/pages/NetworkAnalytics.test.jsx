// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, act } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import api from '../services/api';
import { useAuth } from '../auth/AuthContext';
import NetworkAnalytics from './NetworkAnalytics';

vi.mock('../services/api', () => ({ default: { get: vi.fn(), put: vi.fn() } }));
vi.mock('../auth/AuthContext', () => ({ useAuth: vi.fn() }));

vi.mock('recharts', async importOriginal => ({
  ...await importOriginal(), ResponsiveContainer: () => null
}));

const org = 'a'.repeat(24);
const device = 'b'.repeat(24);
const path = '/network-analytics/series';
const now = 1780000123;
const point = { start: 1779999600, mean: 42, min: 1, max: 99, count: 4 };
const renderPage = () => render(<MemoryRouter><NetworkAnalytics /></MemoryRouter>);
const change = (name, value) => fireEvent.change(screen.getByLabelText(name), { target: { value } });
const load = () => fireEvent.click(screen.getByRole('button', { name: 'Load' }));
const more = () => fireEvent.click(screen.getByText('Load more'));

async function open() {
  renderPage();
  await screen.findByText('Load');
}

describe('Network Analytics', () => {
  beforeEach(() => {
    vi.spyOn(Date, 'now').mockReturnValue(now * 1000);
    useAuth.mockReturnValue({ orgId: org });
    api.get.mockReset().mockResolvedValueOnce({ status: 200 })
      .mockResolvedValue({ data: { points: [], nextCursor: null } });
  });
  afterEach(() => vi.restoreAllMocks());

  it('stops after a rejected probe', async () => {
    api.get.mockReset().mockRejectedValue({ response: { status: 404 } });
    renderPage();
    expect(await screen.findByText('Network analytics is not enabled.')).toBeInTheDocument();
    expect(screen.queryByText('Load')).toBeNull();
    expect(api.get).toHaveBeenCalledTimes(1);
  });

  it('probes one aligned bucket before showing controls', async () => {
    await open();
    const to = Math.floor(now / 300) * 300;
    expect(api.get).toHaveBeenCalledWith(path, { params: {
      org, scope: 'org', metric: 'rx_bps', interval: 300, from: to - 300, to, limit: 1
    } });
    expect(screen.getByLabelText('Window')).toHaveValue('24h');
    expect(screen.queryByLabelText('Device')).toBeNull();
  });

  it.each([['24h', 300, 1], ['7d', 3600, 7], ['30d', 3600, 30]])(
    'loads aligned org data for %s and handles empty results', async (range, interval, days) => {
      await open();
      change('Window', range);
      load();
      const to = Math.floor(now / interval) * interval;
      expect(api.get).toHaveBeenLastCalledWith(path, { params: {
        org, scope: 'org', metric: 'rx_bps', interval, from: to - days * 86400, to
      } });
      expect(await screen.findByText('No analytics data for this range yet.')).toBeInTheDocument();
    });

  it.each([['tunnel', 'Tunnel key', 'tunnel'], ['interface', 'Interface key', 'interface'],
    ['application', 'Application', 'app']])('requires selectors for %s and preserves literal keys',
    async (scope, label, field) => {
      await open();
      api.get.mockResolvedValueOnce({ data: { devices: [{ _id: device, name: 'Router' }] } });
      change('Metric', 'tx_pps');
      change('Scope', scope);
      await screen.findByText('Router');
      expect(screen.getByText('Load')).toBeDisabled();
      if (scope === 'tunnel') expect(Array.from(screen.getByLabelText('Metric').options, o => o.value))
        .toEqual(['rx_bps', 'tx_bps', 'rx_pps', 'tx_pps', 'rtt', 'drop_rate']);
      change('Device', device);
      expect(screen.getByText(label + ' is required.')).toBeInTheDocument();
      load();
      expect(api.get).toHaveBeenCalledTimes(2);
      change(label, 'pci.0000:02:00.00');
      load();
      expect(api.get).toHaveBeenLastCalledWith(path, { params: expect.objectContaining({
        org, device, scope, metric: scope === 'application' ? 'reported' : 'rx_bps', [field]: 'pci.0000:02:00.00'
      }) });
      await screen.findByText(/No analytics data/);
    });

  it.each([[400, /BAD_REQUEST.*metric/], [503, /Analytics service unavailable/],
    [403, /do not have permission/], [404, /Network analytics is not enabled/]])(
    'handles series status %i', async (status, message) => {
      await open();
      api.get.mockRejectedValueOnce({ response: { status, data: { code: 'BAD_REQUEST', field: 'metric' } } });
      load();
      await screen.findByText(message);
      if (status === 404) expect(screen.queryByText('Load')).toBeNull();
    });

  it('appends rows using the original bounds and opaque cursor', async () => {
    await open();
    api.get.mockResolvedValueOnce({ data: { points: [point], nextCursor: 'next+' } })
      .mockResolvedValueOnce({ data: { points: [{ ...point, start: point.start + 300 }], nextCursor: null } });
    load();
    await screen.findByText(new Date(point.start * 1000).toISOString());
    const { params } = api.get.mock.calls[1][1];
    Date.now.mockReturnValue((now + 600) * 1000);
    more();
    expect(api.get).toHaveBeenLastCalledWith(path, { params: { ...params, cursor: 'next+' } });
    await screen.findByText(new Date((point.start + 300) * 1000).toISOString());
    expect(screen.getAllByRole('row')).toHaveLength(3);
    expect(screen.queryByText('Load more')).toBeNull();
  });

  it('blocks pagination outside retention', async () => {
    await open();
    api.get.mockResolvedValueOnce({ data: { points: [], nextCursor: 'next' } });
    load();
    await screen.findByText('Load more');
    Date.now.mockReturnValue((now + 9 * 86400) * 1000);
    more();
    expect(screen.getByText(/past 8 days/)).toBeInTheDocument();
    expect(api.get).toHaveBeenCalledTimes(2);
  });

  it('ignores a stale response after a new load', async () => {
    await open();
    let resolve;
    api.get.mockReturnValueOnce(new Promise(done => { resolve = done; }));
    load();
    change('Window', '7d');
    load();
    await screen.findByText(/No analytics data/);
    await act(async () => resolve({ data: { points: [point] } }));
    expect(screen.queryByRole('table')).toBeNull();
  });
});
