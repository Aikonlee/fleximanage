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

describe('VRF navigation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useAuth.mockReturnValue({ perms: { vrfs: 1, tunnels: 1 }, orgId: 'a' });
  });
  const view = () => <MemoryRouter><Sidebar /></MemoryRouter>;
  const open = () => fireEvent.click(screen.getByRole('button', { name: /Traffic Optimization/ }));

  it('shows the link only for the organization that passed the probe', async () => {
    api.get.mockResolvedValueOnce({ status: 200 }).mockRejectedValueOnce(new Error());
    const { rerender } = render(view());
    open();
    expect(await screen.findByRole('link', { name: 'VRF Segmentation' })).toHaveAttribute('href', '/vrfs');
    useAuth.mockReturnValue({ perms: { vrfs: 1, tunnels: 1 }, orgId: 'b' });
    rerender(view());
    expect(screen.queryByText('VRF Segmentation')).toBeNull();
    expect(api.get).toHaveBeenCalledTimes(2);
  });

  it('hides the link on probe failure', async () => {
    api.get.mockRejectedValue(new Error());
    render(view());
    open();
    await screen.findByText('Tunnels');
    expect(api.get).toHaveBeenCalledTimes(1);
    expect(screen.queryByText('VRF Segmentation')).toBeNull();
  });

  it('skips probing without GET', () => {
    useAuth.mockReturnValue({ perms: { vrfs: 2, tunnels: 1 } });
    render(view());
    open();
    expect(api.get).not.toHaveBeenCalled();
    expect(screen.queryByText('VRF Segmentation')).toBeNull();
  });
});
