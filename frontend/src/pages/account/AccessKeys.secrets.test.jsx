import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import AccountAccessKeys from './AccessKeys';
import { AuthProvider } from '../../auth/AuthContext';
import { clearSession, setSessionTokens } from '../../auth/session';
import api from '../../services/api';

vi.mock('../../services/api', () => ({
  default: { get: vi.fn(), post: vi.fn(), delete: vi.fn() }
}));

const accessToken = `header.${btoa(JSON.stringify({
  _id: 'user', account: 'account', accountName: 'Example account', org: 'org',
  exp: Math.floor(Date.now() / 1000) + 3600, perms: { accesstokens: 15 }
}))}.signature`;
const listedSecret = 'listed-access-key-secret';
const createdSecret = 'created-access-key-secret';

beforeEach(() => {
  localStorage.clear();
  clearSession();
  setSessionTokens(accessToken, 'refresh');
  api.get.mockImplementation(async (url) => url === '/accesstokens'
    ? { data: [{ _id: 'listed', name: 'Existing key', token: listedSecret, to: 'account', role: 'owner', isValid: true }] }
    : { data: [] });
  api.post.mockResolvedValue({ data: { _id: 'created', name: 'New key', token: createdSecret } });
});

afterEach(() => clearSession());

test('access-key list retains only a prefix and closing the form clears the one-time secret', async () => {
  render(<MemoryRouter><AuthProvider><AccountAccessKeys /></AuthProvider></MemoryRouter>);
  expect(await screen.findByText('listed-a…')).toBeInTheDocument();
  expect(screen.queryByText(listedSecret)).not.toBeInTheDocument();

  fireEvent.click(screen.getByRole('button', { name: 'Add Access Key' }));
  fireEvent.change(screen.getByPlaceholderText('e.g. CI Pipeline'), { target: { value: 'New key' } });
  fireEvent.click(screen.getByRole('button', { name: 'Create Key' }));
  expect(await screen.findByText(createdSecret)).toBeInTheDocument();
  await waitFor(() => expect(api.post).toHaveBeenCalled());

  fireEvent.click(screen.getByRole('button', { name: 'Close Form' }));
  expect(screen.queryByText(createdSecret)).not.toBeInTheDocument();
  expect(screen.queryByText(listedSecret)).not.toBeInTheDocument();
  expect(screen.getByText('created-…')).toBeInTheDocument();
});
