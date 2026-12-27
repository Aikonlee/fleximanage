import React from 'react';
import { beforeEach, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import api from '../services/api';
import { useAuth } from '../auth/AuthContext';
import DeviceUpgrade from './DeviceUpgrade';

vi.mock('../services/api', () => ({ default: { get: vi.fn(), post: vi.fn() } }));
vi.mock('../auth/AuthContext', () => ({ useAuth: vi.fn() }));

const devices = [
  { _id: 'a', name: 'North' },
  { _id: 'b', name: 'South' },
  { _id: 'c', name: 'West' },
];
const checkbox = name => within(screen.getByText(name).closest('tr')).getByRole('checkbox');

beforeEach(() => {
  vi.resetAllMocks();
  useAuth.mockReturnValue({ can: (key, method) => key === 'devices' && method === 'post' });
  api.get.mockImplementation(async url => ({
    data: url === '/devices?response=detailed' ? { devices } : null,
  }));
  vi.spyOn(window, 'confirm').mockReturnValue(true);
});

async function show() {
  render(<MemoryRouter><DeviceUpgrade /></MemoryRouter>);
  await screen.findByText('North');
  return screen.getByRole('button', { name: 'Host OS Upgrade...' });
}

it('renders devices and disables host OS upgrade without a selection', async () => {
  const button = await show();
  expect(checkbox('South')).not.toBeChecked();
  expect(button).toBeDisabled();
});

it('confirms selected devices, reports skips, clears selection and refreshes', async () => {
  const message = 'North queued. South skipped because flexiEdge 6.2+ is required.';
  api.post.mockResolvedValue({ status: 202, data: { message } });
  const button = await show();
  fireEvent.click(checkbox('North'));
  fireEvent.click(checkbox('South'));
  api.get.mockClear();
  fireEvent.click(button);
  expect(window.confirm).toHaveBeenCalledWith('Upgrade the host OS on 2 selected device(s)? This may reboot devices.');
  expect(api.post).toHaveBeenCalledTimes(1);
  expect(api.post).toHaveBeenCalledWith('/devices/apply', {
    method: 'osupgrade', devices: { a: true, b: true },
  });
  expect(button).toBeDisabled();
  expect(await screen.findByRole('alert')).toHaveTextContent(message);
  expect(api.get).toHaveBeenCalledWith('/devices?response=detailed');
  expect(checkbox('North')).not.toBeChecked();
  expect(checkbox('South')).not.toBeChecked();
  fireEvent.click(within(screen.getByRole('alert')).getByRole('button'));
  expect(screen.queryByRole('alert')).toBeNull();
});

it('keeps the selection without posting when cancelled', async () => {
  window.confirm.mockReturnValue(false);
  const button = await show();
  fireEvent.click(checkbox('North'));
  fireEvent.click(button);
  expect(window.confirm).toHaveBeenCalledOnce();
  expect(api.post).not.toHaveBeenCalled();
  expect(checkbox('North')).toBeChecked();
});

it('shows API errors and enables retry', async () => {
  api.post.mockRejectedValue({ response: { data: { error: 'Upgrade unavailable' } } });
  const button = await show();
  fireEvent.click(checkbox('South'));
  fireEvent.click(button);
  expect(await screen.findByRole('alert')).toHaveTextContent('Upgrade unavailable');
  expect(checkbox('South')).toBeChecked();
  expect(button).toBeEnabled();
});
