import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import { AuthProvider } from '../auth/AuthContext';
import { clearSession, setSessionToken } from '../auth/session';
import api from '../services/api';
import Devices from './Devices';
import Tunnels from './Tunnels';
import Members from './account/Members';
import Organizations from './Organizations';
import EditOrganization from './EditOrganization';

vi.mock('../services/api', () => ({
  default: { get: vi.fn(), post: vi.fn(), put: vi.fn() }
}));

function login(changes = {}) {
  const claims = {
    _id: 'user', account: 'account', org: 'org', admin: true,
    perms: { devices: 15, organizations: 15, members: 15 },
    exp: Math.floor(Date.now() / 1000) + 3600, ...changes
  };
  setSessionToken(`header.${btoa(JSON.stringify(claims))}.signature`);
}

function mount(page) {
  return render(<AuthProvider><MemoryRouter initialEntries={['/edit/org']}>
    <Routes><Route path="/edit/:id" element={page} /></Routes>
  </MemoryRouter></AuthProvider>);
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.spyOn(window, 'confirm').mockReturnValue(true);
  login();
});
afterEach(() => act(() => clearSession()));

test.each(['resolve', 'reject', 'cancel', 'rotate'])('device batch handles %s', async outcome => {
  api.get.mockResolvedValue({ data: [{ _id: 'a', name: 'Alpha' }, { _id: 'b', name: 'Beta' }] });
  const pending = Promise.withResolvers();
  api.post.mockReturnValueOnce(pending.promise);
  mount(<Devices />);
  await screen.findByText('Alpha');
  fireEvent.click(screen.getByTitle('Select All'));
  fireEvent.click(screen.getByText('Start Device'));
  expect(api.post).toHaveBeenCalledTimes(1);
  await act(async () => {
    if (outcome === 'rotate') login({ orgName: 'Updated' });
    else if (outcome !== 'cancel') login({ account: 'other' });
    if (outcome === 'reject') pending.reject(new Error('Failed'));
    else if (outcome === 'cancel') pending.reject({ code: 'ERR_CANCELED' });
    else pending.resolve({});
  });
  expect(api.post).toHaveBeenCalledTimes(outcome === 'rotate' ? 2 : 1);
});

test('OSPF stops between device lookup and update after a user change', async () => {
  const pending = Promise.withResolvers();
  api.get.mockResolvedValueOnce({ data: [] })
    .mockResolvedValueOnce({ data: [{ _id: 't', num: 42, deviceA: 'a', deviceB: 'b' }] })
    .mockReturnValueOnce(pending.promise);
  mount(<Tunnels />);
  await screen.findByText('#42');
  fireEvent.click(screen.getAllByRole('checkbox')[0]);
  fireEvent.click(screen.getByText('Batch OSPF (1)'));
  expect(api.get.mock.calls.at(-1)[0]).toBe('/devices/a');
  await act(async () => {
    login({ _id: 'other' });
    pending.resolve({ data: { interfaces: [{ isAssigned: true, IPv4: '10.0.0.1', type: 'LAN' }] } });
  });
  expect(api.put).not.toHaveBeenCalled();
  expect(api.get).toHaveBeenCalledTimes(3);
});

const members = (name, total = 26) => ({
  data: { items: [{ _id: name, user__id: name, user_name: name }], total }
});

test('member selection is page-local and promotion requires confirmation', async () => {
  api.get.mockResolvedValueOnce(members('Alpha')).mockResolvedValue(members('Beta'));
  mount(<Members />);
  await screen.findByText('Alpha');
  fireEvent.click(screen.getAllByRole('checkbox')[0]);
  fireEvent.click(screen.getByText('Next'));
  await screen.findByText('Beta');
  expect(screen.getAllByRole('checkbox')[0]).not.toBeChecked();
  expect(screen.queryByText('Batch Verify')).toBeNull();
  fireEvent.click(screen.getAllByRole('checkbox')[1]);
  window.confirm.mockReturnValueOnce(false);
  fireEvent.click(screen.getByText('Batch Promote Admin'));
  expect(api.post).not.toHaveBeenCalled();
  await act(async () => fireEvent.click(screen.getByText('Batch Promote Admin')));
  expect(api.post).toHaveBeenCalledWith('/users/admin/batch', { promote: ['Beta'] });
});

test('a late member filter response cannot restore rows or pagination', async () => {
  const pending = Promise.withResolvers();
  api.get.mockResolvedValueOnce(members('Alpha')).mockReturnValueOnce(pending.promise)
    .mockResolvedValueOnce(members('Beta', 1));
  mount(<Members />);
  await screen.findByText('Alpha');
  fireEvent.click(screen.getAllByRole('checkbox')[0]);
  fireEvent.click(screen.getByText('Verified'));
  expect(screen.queryByText('Batch Verify')).toBeNull();
  fireEvent.click(screen.getByText('Unverified'));
  await screen.findByText('Beta');
  await act(async () => pending.resolve(members('Stale')));
  expect(screen.queryByText('Stale')).toBeNull();
  expect(screen.getByText('Next')).toBeDisabled();
});

test('organizations reload on user change but stay mounted on org selection', async () => {
  api.get.mockResolvedValueOnce({ data: [{ _id: 'org', name: 'Alpha' }] })
    .mockResolvedValueOnce({ data: [] });
  mount(<Organizations />);
  await screen.findByText('Alpha');
  act(() => login({ org: 'other' }));
  expect(api.get).toHaveBeenCalledTimes(1);
  await act(async () => login({ _id: 'other' }));
  expect(screen.queryByText('Alpha')).toBeNull();
  expect(api.get).toHaveBeenCalledTimes(2);
});

test('edit draft survives org selection but cannot cross accounts or target a mismatched response', async () => {
  api.get.mockResolvedValueOnce({ data: { _id: 'org', name: 'Alpha', group: 'Group' } })
    .mockResolvedValueOnce({ data: { _id: 'wrong', name: 'Beta' } });
  mount(<EditOrganization />);
  fireEvent.change(await screen.findByDisplayValue('Alpha'), { target: { value: 'Draft' } });
  act(() => login({ org: 'other' }));
  expect(screen.getByDisplayValue('Draft')).toBeInTheDocument();
  await act(async () => login({ account: 'other' }));
  expect(screen.queryByDisplayValue('Draft')).toBeNull();
  expect(screen.getByText('Save Changes')).toBeDisabled();
  expect(api.put).not.toHaveBeenCalled();
});
