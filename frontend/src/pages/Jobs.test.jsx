import React from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import api from '../services/api';
import { useAuth } from '../auth/AuthContext';
import Jobs from './Jobs';

vi.mock('../services/api', () => ({ default: { get: vi.fn(), delete: vi.fn() } }));
vi.mock('../auth/AuthContext', () => ({ useAuth: vi.fn() }));

const job = { _id: 12, type: 'sync', device: { hostname: 'router' }, state: 'active',
  progress: 0, data: { message: { title: 'Sync device' } } };
const show = () => render(<MemoryRouter><Jobs /></MemoryRouter>);

beforeEach(() => {
  useAuth.mockReturnValue({ can: (key, method) => key === 'jobs' && ['get', 'delete'].includes(method) });
  api.get.mockResolvedValue({ data: [job] });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

it('shows jobs and falls back to task title and type', async () => {
  api.get.mockResolvedValue({ data: [job, { ...job, _id: 13, data: { tasks: [{ title: 'Restart' }] } },
    { ...job, _id: 14, data: {} }] });
  show();
  await screen.findByText('Sync device');
  screen.getByText('Restart');
  screen.getByText('sync');
  screen.getByText('ID');
  screen.getAllByText(/^active$/i, { selector: 'span' });
  screen.getByText('Troubleshoot');
  expect(api.get).toHaveBeenCalledWith('/jobs', { params: { status: 'all', offset: 0, limit: 200 } });
});

it('filters jobs by status', async () => {
  show();
  await screen.findByText('Sync device');
  api.get.mockResolvedValue({ data: [] });
  fireEvent.change(screen.getByLabelText('Status'), { target: { value: 'failed' } });
  await screen.findByText('No jobs found.');
  expect(api.get).toHaveBeenLastCalledWith('/jobs', { params: { status: 'failed', offset: 0, limit: 200 } });
});

it('shows the returned job in a dialog', async () => {
  show();
  fireEvent.click(await screen.findByText('View'));
  expect(screen.getByRole('dialog').querySelector('pre').textContent).toBe(JSON.stringify(job, null, 2));
});

it('confirms deletion and refreshes', async () => {
  const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValue(true);
  show();
  const button = await screen.findByText('Delete');
  fireEvent.click(button);
  expect(api.delete).not.toHaveBeenCalled();
  fireEvent.click(button);
  expect(confirm).toHaveBeenCalledTimes(2);
  expect(api.delete).toHaveBeenCalledWith('/jobs/12');
  await waitFor(() => expect(api.get).toHaveBeenCalledTimes(2));
});

it('allows viewing without delete permission', async () => {
  useAuth.mockReturnValue({ can: (key, method) => key === 'jobs' && method === 'get' });
  show();
  await screen.findByText('View');
  expect(screen.queryByText('Delete')).toBeNull();
});

it('retries a failed request and supports manual refresh', async () => {
  api.get.mockRejectedValueOnce(new Error('offline'));
  show();
  screen.getByRole('status');
  fireEvent.click(await screen.findByText('Retry'));
  await screen.findByText('Sync device');
  api.get.mockResolvedValue({ data: [] });
  fireEvent.click(screen.getByText('Refresh'));
  await screen.findByText('No jobs found.');
});
