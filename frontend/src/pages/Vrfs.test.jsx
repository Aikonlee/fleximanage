// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import api from '../services/api';
import { useAuth } from '../auth/AuthContext';
import Vrfs from './Vrfs';

vi.mock('../services/api', () => ({ default: { get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn() } }));
vi.mock('../auth/AuthContext', () => ({ useAuth: vi.fn() }));

const off = { response: { status: 404, data: { code: 'NOT_FOUND' } } };
const renderPage = () => render(<MemoryRouter><Vrfs /></MemoryRouter>);
const click = name => fireEvent.click(screen.getByRole('button', { name }));
const change = (label, value) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const route = { destination: '10.0.0.0/24', gateway: '10.1.0.1', interface: 'lan:1', metric: 0 };
const body = { device: 'd', name: 'blue', description: 'Office', vrfId: 1001,
  interfaces: ['lan:1'], subInterfaces: ['lan:1:5'], routes: [route], exports: [] };
const row = { ...body, _id: 'v', revision: 4 };
const device = { _id: 'd', name: 'Router', interfaces: [
  { devId: 'lan.1', isAssigned: true, type: 'TRUNK' },
  { devId: 'lan.1.5', parentDevId: 'lan.1', vlanTag: 5, isAssigned: true },
  { devId: 'wan', type: 'WAN', isAssigned: true }
] };
beforeEach(() => {
  vi.resetAllMocks();
  useAuth.mockReturnValue({ can: key => key === 'vrfs' });
  api.get.mockImplementation(async (url, { params } = {}) => {
    if (url === '/devices?response=detailed') return { data: [device] };
    if (url === '/vrfs' && params.limit === 1) return { status: 200 };
    if (url === '/vrfs') return { data: { items: [{ _id: 'v' }] } };
    if (url === '/vrfs/v') return { data: row };
    if (url === '/vrfs/devices/d/status') return { data: { saved: [row], observed: null, generation: 2, state: 'pending' } };
    throw new Error(url);
  });
});
afterEach(() => vi.restoreAllMocks());

async function ready() {
  renderPage();
  await screen.findByText('blue');
}

it('stops after a failed probe', async () => {
  api.get.mockRejectedValueOnce(off);
  renderPage();
  await screen.findByText(/not enabled/);
  expect(screen.queryAllByRole('button')).toHaveLength(0);
  expect(api.get).toHaveBeenCalledTimes(1);
});

it('hides controls on list 404', async () => {
  api.get.mockResolvedValueOnce({ status: 200 }).mockResolvedValueOnce({ data: [] }).mockRejectedValueOnce(off);
  renderPage();
  await screen.findByText(/not enabled/);
  expect(screen.queryAllByRole('button')).toHaveLength(0);
  expect(api.get).toHaveBeenCalledTimes(3);
});

it('loads details for summaries', async () => {
  await ready();
  for (const value of ['Office', 'lan:1, lan:1:5', route.destination]) expect(screen.getByText(value)).toBeInTheDocument();
});

async function create() {
  await ready();
  click('Create');
  change('Device', 'd');
  change('Name', 'blue');
  change('Description', 'Office');
  change('VRF ID', '1001');
  for (const key of ['lan:1', 'lan:1:5']) fireEvent.click(screen.getByLabelText(key));
  expect(screen.queryByLabelText('wan')).toBeNull();
  click('Add route');
  change('Destination CIDR', route.destination);
  change('Gateway', route.gateway);
  change('Route interface', route.interface);
}

it.each([
  ['Name', 'Bad', /lowercase/], ['Name', 'default', /reserved/], ['Name', 'global', /reserved/],
  ['VRF ID', '999', /1000 to 65535/], ['VRF ID', '65536', /1000 to 65535/],
  ['Destination CIDR', '300.0.0.0/8', /prefix/], ['Destination CIDR', '0.0.0.0/0', /prefix/],
  ['Gateway', '0.0.0.0', /nonzero/], ['Metric', '1.5', /Metric must/]
])('rejects %s %s', async (label, value, expected) => {
  await create();
  change(label, value);
  click('Save');
  expect(screen.getByText(expected)).toBeInTheDocument();
  expect(api.post).not.toHaveBeenCalled();
});

it('rejects duplicate destinations', async () => {
  await create();
  click('Add route');
  fireEvent.change(screen.getAllByLabelText('Destination CIDR')[1], { target: { value: route.destination } });
  click('Save');
  expect(screen.getByText(/Duplicate/)).toBeInTheDocument();
  expect(api.post).not.toHaveBeenCalled();
});

it('rejects a route after unbinding its interface', async () => {
  await create();
  fireEvent.click(screen.getByLabelText('lan:1'));
  click('Save');
  expect(screen.getByText(/bound interface/)).toBeInTheDocument();
  expect(api.post).not.toHaveBeenCalled();
});

it('creates with empty exports and without revision', async () => {
  await create();
  click('Save');
  expect(api.post).toHaveBeenCalledWith('/vrfs', body);
  await screen.findByText('Create');
});

it('freezes device and ID and updates with revision', async () => {
  await ready();
  click('Edit');
  expect(screen.getByLabelText('Device')).toBeDisabled();
  expect(screen.getByLabelText('VRF ID')).toBeDisabled();
  change('Name', 'green');
  click('Save');
  expect(api.put).toHaveBeenCalledWith('/vrfs/v', { ...body, name: 'green', revision: 4 });
  await screen.findByText('Create');
});

it('preserves existing exports when editing a VRF', async () => {
  const exports = [{ to: 'abc', prefix: '192.0.2.0/24' }];
  const get = api.get.getMockImplementation();
  api.get.mockImplementation((url, options) => url === '/vrfs/v'
    ? Promise.resolve({ data: { ...row, exports } }) : get(url, options));
  await ready();
  click('Edit');
  change('Name', 'green');
  click('Save');
  expect(api.put).toHaveBeenCalledWith('/vrfs/v', { ...body, name: 'green', revision: 4, exports });
  await screen.findByText('Create');
});

it('reports conflict and reloads without retrying', async () => {
  await ready();
  api.put.mockRejectedValueOnce({ response: { status: 409, data: { code: 'REVISION_CONFLICT', field: 'revision' } } });
  click('Edit');
  click('Save');
  await screen.findByText(/REVISION_CONFLICT · revision/);
  await waitFor(() => expect(api.get.mock.calls.filter(([url]) => url === '/vrfs/v')).toHaveLength(2));
  expect(api.put).toHaveBeenCalledTimes(1);
});

it('confirms and deletes with revision', async () => {
  await ready();
  vi.spyOn(window, 'confirm').mockReturnValue(true);
  click('Delete');
  expect(api.delete).toHaveBeenCalledWith('/vrfs/v', { params: { revision: 4 } });
  await waitFor(() => expect(api.get.mock.calls.length).toBeGreaterThan(4));
});

it('keeps viewers read only', async () => {
  useAuth.mockReturnValue({ can: () => false });
  await ready();
  expect(screen.queryByRole('button', { name: /Create|Edit|Delete/ })).toBeNull();
  expect(screen.getByLabelText('Status device')).toBeInTheDocument();
});

it('distinguishes saved state from missing observations', async () => {
  await ready();
  change('Status device', 'd');
  await screen.findByText(/Saved: 1001 \(revision 4\)/);
  expect(screen.getByText(/Observed: not observed yet/)).toBeInTheDocument();
});
