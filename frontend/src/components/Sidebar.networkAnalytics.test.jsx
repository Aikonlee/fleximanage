// @vitest-environment jsdom
import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import api from '../services/api';
import { useAuth } from '../auth/AuthContext';
import Sidebar from './Sidebar';

vi.mock('../services/api', () => ({ default: { get: vi.fn(), put: vi.fn() } }));
vi.mock('../auth/AuthContext', () => ({ useAuth: vi.fn() }));

const orgId = 'a'.repeat(24);
function mount(perms = { devices: 1 }) {
  useAuth.mockReturnValue({ perms, orgId, orgName: 'Test', isAdmin: false });
  return render(<MemoryRouter><Sidebar /></MemoryRouter>);
}

describe('Sidebar Network Analytics', () => {
  beforeEach(() => { api.get.mockReset(); });

  it('shows the link after a successful probe', async () => {
    api.get.mockResolvedValue({ status: 200 });
    mount();
    fireEvent.click(screen.getByRole('button', { name: /Dashboards/ }));
    expect(await screen.findByRole('link', { name: 'Network Analytics' }))
      .toHaveAttribute('href', '/dashboards/network-analytics');
  });

  it('hides the link on a failed probe', async () => {
    api.get.mockRejectedValue({ response: { status: 404 } });
    mount();
    fireEvent.click(screen.getByRole('button', { name: /Dashboards/ }));
    expect(api.get).toHaveBeenCalledTimes(1);
    await api.get.mock.results[0].value.catch(() => {});
    expect(screen.queryByText('Network Analytics')).toBeNull();
  });

  it('skips the probe without device permission', () => {
    mount(null);
    expect(api.get).not.toHaveBeenCalled();
  });
});
