import { it } from 'vitest';
import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import DeviceInfo from './DeviceInfo';
import api from '../services/api';

const DEVICE_ID = 'dev-1';
const mockNavigate = vi.fn();

vi.mock('react-router-dom', async () => {
  const actual = await vi.importActual('react-router-dom');
  return {
    ...actual,
    useParams: () => ({ deviceId: DEVICE_ID }),
    useNavigate: () => mockNavigate,
  };
});

vi.mock('../services/api', () => ({
  default: Object.assign(vi.fn(), {
    get: vi.fn(),
    post: vi.fn(),
    put: vi.fn(),
    patch: vi.fn(),
    delete: vi.fn(),
  }),
  inferBaseURL: vi.fn(() => ''),
}));

vi.mock('../components/common/PermissionButton', async () => {
  const { Button } = await import('react-bootstrap');
  return {
    default: ({ permKey: _permKey, method: _method, native, ...props }) => (
      native ? <button type="button" {...props} /> : <Button {...props} />
    ),
  };
});

import { useAuth } from '../auth/AuthContext';
vi.mock('../auth/AuthContext', () => ({ useAuth: vi.fn() }));

beforeEach(() => {
  localStorage.setItem('token', 'test-token');
  useAuth.mockReturnValue({ perms: { vrfs: 1 }, can: () => false });
  api.mockImplementation(async ({ url }) => ({ status: 200, data: url.endsWith('staticroutes') ? [] :
    { _id: DEVICE_ID, machineId: 'edge', interfaces: [], dhcp: [], firewall: { rules: [] } } }));
  api.get.mockReset();
});
afterEach(() => localStorage.removeItem('token'));

async function open() {
  render(<MemoryRouter><DeviceInfo /></MemoryRouter>);
  fireEvent.click(await screen.findByText('Configuration'));
}

it('hides VRF after a failed probe', async () => {
  api.get.mockRejectedValue(new Error());
  await open();
  expect(api.get).toHaveBeenCalledTimes(1);
  expect(screen.queryByText('VRF')).toBeNull();
});

it('shows device bindings and saved and observed state separately', async () => {
  api.get.mockImplementation(async (url, { params } = {}) => {
    if (params?.limit === 1) return { status: 200 };
    if (params?.device === DEVICE_ID) return { data: { items: [{ _id: 'v' }] } };
    if (url === '/vrfs/v') return { data: { _id: 'v', name: 'blue', vrfId: 1001, revision: 3, interfaces: ['lan'] } };
    if (url === '/vrfs/devices/dev-1/status') return { data: { saved: [{ vrfId: 1001, revision: 3 }], observed: null, state: 'pending', generation: 1 } };
    throw new Error(url);
  });
  await open();
  fireEvent.click(await screen.findByText('VRF'));
  expect(await screen.findByText('blue')).toBeInTheDocument();
  expect(screen.getByText('lan')).toBeInTheDocument();
  expect(screen.getByText(/Saved: 1001 \(revision 3\)/)).toBeInTheDocument();
  expect(screen.getByText(/Observed: not observed yet/)).toBeInTheDocument();
  expect(screen.getByText('Manage in VRF Segmentation')).toHaveAttribute('href', '/vrfs');
});

it('silently removes the tab when the device list returns 404', async () => {
  api.get.mockResolvedValueOnce({ status: 200 }).mockRejectedValueOnce({ response: { status: 404 } });
  await open();
  fireEvent.click(await screen.findByText('VRF'));
  await waitFor(() => expect(screen.queryByText('VRF')).toBeNull());
  expect(screen.queryByRole('alert')).toBeNull();
  expect(api.get).toHaveBeenCalledTimes(2);
});
