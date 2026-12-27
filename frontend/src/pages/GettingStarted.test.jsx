import React from 'react';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import GettingStarted from './GettingStarted';
import api from '../services/api';

vi.mock('../services/api', () => ({
  default: { get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn() }
}));

const devices = '/devices?response=detailed';
let responses;

beforeEach(() => {
  vi.clearAllMocks();
  responses = {
    '/tokens': [{ token: 'hidden-secret' }],
    [devices]: [{}, { isApproved: true, interfaces: [{ isAssigned: false }] }],
    '/tunnels': [{ isActive: false }]
  };
  api.get.mockImplementation(async path => {
    const data = responses[path];
    if (data instanceof Error) throw data;
    return { data };
  });
});

afterEach(() => {
  expect(api.post).not.toHaveBeenCalled();
  expect(api.put).not.toHaveBeenCalled();
  expect(api.delete).not.toHaveBeenCalled();
});

function showChecklist() {
  render(<MemoryRouter><GettingStarted /></MemoryRouter>);
}

test('shows mixed progress and links without revealing token values', async () => {
  showChecklist();
  expect(screen.getByRole('status')).toHaveTextContent('Loading checklist');
  expect(screen.getByRole('button', { name: 'Refresh' })).toBeDisabled();
  expect(await screen.findByText('3 of 5 steps complete')).toBeInTheDocument();
  expect(screen.queryByText(/hidden-secret/)).not.toBeInTheDocument();
  const rows = within(screen.getByRole('list', { name: 'Getting started steps' })).getAllByRole('listitem');
  const expected = [
    ['Create a device token', 'Complete', '/tokens'],
    ['Register and approve a device', 'Complete', '/devices'],
    ['Configure interfaces', 'Incomplete', '/devices'],
    ['Create a tunnel', 'Complete', '/tunnels'],
    ['Verify connectivity', 'Incomplete', '/dashboards/network']
  ];
  expected.forEach(([title, state, path], index) => {
    const row = within(rows[index]);
    expect(row.getByText(title)).toBeInTheDocument();
    expect(row.getByText(state)).toBeInTheDocument();
    expect(row.getByRole('link', { name: /^Open / })).toHaveAttribute('href', path);
  });
});

test('a token 403 leaves the token step incomplete', async () => {
  responses['/tokens'] = Object.assign(new Error('Forbidden'), { response: { status: 403 } });
  showChecklist();
  expect(await screen.findByText('2 of 5 steps complete')).toBeInTheDocument();
  expect(screen.getByText('Create a device token').closest('li')).toHaveTextContent('Incomplete');
});

test.each([devices, '/tunnels'])('retries a failed %s request', async path => {
  responses[path] = new Error('Unavailable');
  showChecklist();
  expect(await screen.findByRole('alert')).toHaveTextContent('Could not load');
  responses[path] = [];
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  expect(await screen.findByText('2 of 5 steps complete')).toBeInTheDocument();
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
});

test.each([{ isActive: true }, { tunnelStatus: 'Connected' }])('refresh reads all endpoints and recognizes %o', async tunnel => {
  showChecklist();
  await screen.findByText('3 of 5 steps complete');
  responses[devices].push({ interfaces: [{ isAssigned: true }] });
  responses['/tunnels'].push(tunnel);
  fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
  expect(await screen.findByText('5 of 5 steps complete')).toBeInTheDocument();
  for (const path of Object.keys(responses)) {
    expect(api.get.mock.calls.filter(([url]) => url === path)).toHaveLength(2);
  }
});
