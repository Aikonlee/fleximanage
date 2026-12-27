// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import api from '../services/api';
import { useAuth } from '../auth/AuthContext';
import AppDiversions from './AppDiversions';

vi.mock('../services/api', () => ({ default: { get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn() } }));
vi.mock('../auth/AuthContext', () => ({ useAuth: vi.fn() }));

const path = '/app-diversions';
const body = {
  name: 'web', device: 'd1', enabled: true,
  subject: { kind: 'app', application: 'a1', identifier: 'proxy' },
  match: { protocol: 'tcp', ports: { from: 443, to: 443 } },
  egress: { kind: 'underlay' }
};
const policy = { ...body, _id: 'p1', revision: 7 };
const devices = [{ _id: 'd1', name: 'Router', applications: [
  { app: 'a1', identifier: 'proxy', status: 'installed' },
  { app: 'a2', identifier: 'pending', status: 'installed', pendingToUpgrade: true }
] }, { _id: 'd2', name: 'Other' }];
const status = { saved: [{ id: 'p1', revision: 7 }], observed: null, state: 'pending', generation: 0 };
const off = { response: { status: 404, data: { code: 'NOT_FOUND' } } };
const renderPage = () => render(<MemoryRouter><AppDiversions /></MemoryRouter>);
const click = name => fireEvent.click(screen.getByRole('button', { name }));
const change = (label, value) => fireEvent.change(screen.getByLabelText(label), { target: { value } });

describe('App Diversion', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    useAuth.mockReturnValue({ can: key => key === 'appDiversions' });
    api.get.mockImplementation(async url => {
      if (url === '/devices?response=detailed') return { data: devices };
      if (url === path) return { status: 200, data: { items: [{ _id: 'p1', revision: 7 }] } };
      if (url === path + '/p1') return { data: policy };
      if (url.endsWith('/status')) return { data: status };
      throw new Error(url);
    });
  });
  afterEach(() => vi.restoreAllMocks());

  it('stops after a disabled probe', async () => {
    api.get.mockRejectedValueOnce(off);
    renderPage();
    expect(await screen.findByText(/not enabled/)).toBeInTheDocument();
    expect(api.get).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('hides controls on list 404 after a successful probe', async () => {
    api.get.mockResolvedValueOnce({ status: 200 }).mockResolvedValueOnce({ data: devices }).mockRejectedValueOnce(off);
    renderPage();
    expect(await screen.findByText(/not enabled/)).toBeInTheDocument();
    expect(screen.queryByRole('button')).toBeNull();
    expect(api.delete).not.toHaveBeenCalled();
  });

  it('loads policy details for summary rows', async () => {
    renderPage();
    expect(await screen.findByText('web')).toBeInTheDocument();
    expect(screen.getByText('proxy')).toBeInTheDocument();
    expect(screen.getByText(/tcp 443–443/)).toBeInTheDocument();
    expect(screen.getByText('underlay')).toBeInTheDocument();
  });

  it('keeps viewers read-only', async () => {
    useAuth.mockReturnValue({ can: (_, method) => method === 'get' });
    renderPage();
    await screen.findByText('web');
    expect(screen.queryByRole('button', { name: /Create|Edit|Delete/ })).toBeNull();
  });

  it('posts only the selected installed app and typed policy fields', async () => {
    renderPage();
    await screen.findByText('web');
    click('Create');
    change('Device', 'd1');
    expect(screen.queryByRole('option', { name: 'pending' })).toBeNull();
    change('Application', 'a1/proxy');
    change('Name', 'web');
    fireEvent.click(screen.getByLabelText('Enabled'));
    change('Port from', '443');
    change('Port to', '443');
    click('Save');
    await waitFor(() => expect(api.post).toHaveBeenCalledWith(path, body));
    await screen.findByText('web');
  });

  it('rejects malformed CIDR, invalid name and reversed ports locally', async () => {
    renderPage();
    await screen.findByText('web');
    click('Edit');
    change('Name', 'Bad');
    click('Save');
    expect(screen.getByText(/Start the name/)).toBeInTheDocument();
    change('Name', 'good');
    change('Source CIDR', '300.0.0.1/24');
    click('Save');
    expect(screen.getByText(/valid IPv4/)).toBeInTheDocument();
    change('Source CIDR', '');
    change('Port from', '444');
    click('Save');
    expect(screen.getByText(/ascending order/)).toBeInTheDocument();
    expect(api.put).not.toHaveBeenCalled();
  });

  it('puts the current revision and edited fields', async () => {
    renderPage();
    await screen.findByText('web');
    click('Edit');
    change('Name', 'secure');
    click('Save');
    await waitFor(() => expect(api.put).toHaveBeenCalledWith(path + '/p1', { ...body, revision: 7, name: 'secure' }));
    await screen.findByText('web');
  });

  it.each(['REVISION_CONFLICT', 'NAME_CONFLICT'])('reloads and reports %s', async code => {
    api.put.mockRejectedValueOnce({ response: { status: 409, data: { code } } });
    renderPage();
    await screen.findByText('web');
    click('Edit');
    click('Save');
    expect(await screen.findByText(code)).toBeInTheDocument();
    await waitFor(() => expect(api.get.mock.calls.filter(([url]) => url === path + '/p1')).toHaveLength(2));
  });

  it('deletes with the displayed revision query', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    renderPage();
    await screen.findByText('web');
    click('Delete');
    expect(api.delete).toHaveBeenCalledWith(path + '/p1', { params: { revision: 7 } });
    await waitFor(() => expect(api.get.mock.calls.filter(([url]) => url === path + '/p1')).toHaveLength(2));
  });

  it('distinguishes saved revisions from missing observations and discards late status', async () => {
    renderPage();
    await screen.findByText('web');
    let resolve;
    api.get.mockReturnValueOnce(new Promise(done => { resolve = done; }));
    change('Status device', 'd2');
    change('Status device', 'd1');
    expect(await screen.findByText('Saved: p1 (revision 7)')).toBeInTheDocument();
    expect(screen.getByText(/not observed yet/)).toBeInTheDocument();
    await act(async () => resolve({ data: { ...status, generation: 99 } }));
    expect(screen.getByText(/State: pending · Generation: 0/)).toBeInTheDocument();
  });
});
