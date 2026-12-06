import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import DeviceComponentUpgrade from './DeviceComponentUpgrade';
import api from '../../services/api';

vi.mock('../../services/api', () => ({
  default: {
    post: vi.fn(),
  },
}));

const device = {
  _id: '507f1f77bcf86cd799439011',
  versions: { agent: '6.5.19' },
};

beforeEach(() => {
  vi.clearAllMocks();
});

test('checks component updates with 120s timeout, renders English UI, and resets checking state in finally', async () => {
  api.post.mockResolvedValueOnce({
    data: {
      hasUpdate: true,
      canComponentUpgrade: true,
      allowlisted: false,
      currentVersion: '6.5.19',
      candidate: { version: '6.6.7-1', sha256: 'abc123' },
    },
  });

  render(<DeviceComponentUpgrade device={device} />);

  const checkButton = screen.getByRole('button', { name: /Check for New Component Version/i });
  fireEvent.click(checkButton);

  expect(api.post).toHaveBeenCalledWith(
    '/componentCandidates/check',
    { deviceUuid: device._id },
    { timeout: 120_000 }
  );

  expect(await screen.findByText(/Found new component version: 6\.6\.7-1/i)).toBeInTheDocument();
  expect(screen.getByText(/device is not in the component allowlist/i)).toBeInTheDocument();
  await waitFor(() => {
    expect(screen.getByRole('button', { name: /Check for New Component Version/i })).not.toBeDisabled();
  });
});

test('resets checking and upgrading buttons on API failure via finally', async () => {
  api.post.mockRejectedValueOnce(new Error('network error'));

  render(<DeviceComponentUpgrade device={device} />);

  fireEvent.click(screen.getByRole('button', { name: /Check for New Component Version/i }));
  expect(await screen.findByText(/network error/i)).toBeInTheDocument();
  await waitFor(() => {
    expect(screen.getByRole('button', { name: /Check for New Component Version/i })).not.toBeDisabled();
  });

  api.post.mockResolvedValueOnce({
    data: {
      hasUpdate: true,
      canComponentUpgrade: true,
      allowlisted: true,
      currentVersion: '6.5.19',
      candidate: { version: '6.6.7-1', sha256: 'abc123' },
    },
  });
  api.post.mockRejectedValueOnce(new Error('dispatch failed'));

  fireEvent.click(screen.getByRole('button', { name: /Check for New Component Version/i }));
  const upgradeButton = await screen.findByRole('button', { name: /Manual upgrade/i });
  fireEvent.click(upgradeButton);

  expect(await screen.findByText(/dispatch failed/i)).toBeInTheDocument();
  await waitFor(() => {
    expect(screen.getByRole('button', { name: /Manual upgrade/i })).not.toBeDisabled();
  });
});
