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

describe('Sidebar NetFlow entry', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useAuth.mockReturnValue({
      perms: { netflow: 1, devices: 1 }, isAdmin: false, orgName: 'Test',
    });
    api.get.mockImplementation(url => {
      if (url === '/devices?response=detailed') return Promise.resolve({ data: [{ id: 'device-1' }] });
      if (url.endsWith('/settings')) return Promise.resolve({ data: {} });
      return Promise.reject(new Error('Unexpected request'));
    });
  });

  const renderSidebar = () => render(<MemoryRouter><Sidebar /></MemoryRouter>);

  it('shows NetFlow under Dashboards when the probe succeeds', async () => {
    renderSidebar();
    fireEvent.click(screen.getByRole('button', { name: /Dashboards/ }));
    expect(await screen.findByRole('link', { name: 'NetFlow' })).toBeInTheDocument();
  });

  it('hides NetFlow when the probe fails', async () => {
    api.get.mockRejectedValue(new Error('unavailable'));
    renderSidebar();
    const dashboards = screen.getByRole('button', { name: /Dashboards/ });
    expect(dashboards).toBeInTheDocument();
    fireEvent.click(dashboards);
    expect(screen.queryByRole('link', { name: 'NetFlow' })).not.toBeInTheDocument();
  });

  it('does not request devices or settings without NetFlow permission', async () => {
    useAuth.mockReturnValue({ perms: null, isAdmin: false, orgName: 'Test' });
    renderSidebar();
    expect(screen.queryByRole('link', { name: 'NetFlow' })).not.toBeInTheDocument();
    expect(api.get).not.toHaveBeenCalled();
  });
});
