import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import Tokens from './Tokens';
import { AuthProvider } from '../auth/AuthContext';
import { clearSession, setSessionTokens } from '../auth/session';
import api from '../services/api';

vi.mock('../services/api', () => ({
  default: { get: vi.fn(), post: vi.fn(), delete: vi.fn() }
}));

const accessToken = `header.${btoa(JSON.stringify({
  _id: 'user', account: 'account', org: 'org', exp: Math.floor(Date.now() / 1000) + 3600,
  perms: { tokens: 15 }
}))}.signature`;
const listedSecret = 'listed-token-secret-value';
const createdSecret = 'created-token-secret-value';

beforeEach(() => {
  localStorage.clear();
  clearSession();
  setSessionTokens(accessToken, 'refresh');
  api.get.mockResolvedValue({
    data: [{ _id: 'listed', name: 'Existing token', token: listedSecret, createdAt: '2025-01-01' }]
  });
  api.post.mockResolvedValue({
    data: { _id: 'created', name: 'New token', token: createdSecret, createdAt: '2025-02-01' }
  });
});

afterEach(() => clearSession());

test('token list retains only a prefix and closing the create form clears the one-time secret', async () => {
  render(<MemoryRouter><AuthProvider><Tokens /></AuthProvider></MemoryRouter>);
  expect(await screen.findByText('listed-t…')).toBeInTheDocument();
  expect(screen.queryByText(listedSecret)).not.toBeInTheDocument();
  expect(screen.getAllByTitle('Copy Token')[0]).toBeDisabled();

  fireEvent.click(screen.getByRole('button', { name: 'New Token' }));
  fireEvent.change(screen.getByPlaceholderText('e.g. device-onboarding'), { target: { value: 'New token' } });
  fireEvent.click(screen.getByRole('button', { name: 'Create' }));
  expect(await screen.findByText(createdSecret)).toBeInTheDocument();
  await waitFor(() => expect(api.post).toHaveBeenCalled());

  fireEvent.click(screen.getByRole('button', { name: 'Close Form' }));
  expect(screen.queryByText(createdSecret)).not.toBeInTheDocument();
  expect(screen.queryByText(listedSecret)).not.toBeInTheDocument();
  expect(screen.getByText('created-…')).toBeInTheDocument();
});
