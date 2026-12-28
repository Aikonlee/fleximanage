import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import React from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import DeviceInfo from './DeviceInfo';
import api from '../services/api';
import { clearSession, setSessionToken } from '../auth/session';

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

const makeSampleDevice = () => ({
  _id: DEVICE_ID,
  machineId: 'edge-machine-01',
  name: 'Edge Router 1',
  description: 'Primary branch edge',
  isApproved: true,
  isConnected: true,
  state: 'running',
  interfaces: [
    {
      _id: 'iface-1',
      devId: 'pci:0000:00:08.00',
      mtu: 1500,
      name: 'eth0',
      type: 'WAN',
      isAssigned: true,
      IPv4: '198.51.100.10',
      IPv4Mask: '24',
      gateway: '198.51.100.1',
      linkStatus: 'up',
      routing: 'None',
    },
    {
      _id: 'iface-2',
      name: 'eth1',
      type: 'LAN',
      isAssigned: true,
      IPv4: '10.0.1.1',
      IPv4Mask: '24',
      gateway: '',
      linkStatus: 'up',
      routing: 'OSPF',
    },
    { _id: 'lte-1', name: 'wwan0', deviceType: 'lte', type: 'WAN', isAssigned: true },
    { _id: 'wifi-1', name: 'wlan0', deviceType: 'wifi', type: 'LAN', isAssigned: true },
    { _id: 'ppp-1', name: 'ppp0', deviceType: 'pppoe', type: 'WAN', isAssigned: true, metric: '42' },
  ],
  dhcp: [],
  firewall: { rules: [] },
  routingFilters: [],
  edgeLoopbacks: [],
});

let alertSpy;

function stubDeviceApi(initialDevice = makeSampleDevice()) {
  let currentDevice = initialDevice;
  api.mockImplementation(async (config) => {
    const method = (config.method || 'GET').toUpperCase();
    const url = config.url || '';

    if (method === 'GET' && (url === `/devices/${DEVICE_ID}` || url.startsWith(`/devices/${DEVICE_ID}?`))) {
      return { status: 200, data: currentDevice };
    }
    if (method === 'GET' && url === `/devices/${DEVICE_ID}/staticroutes`) {
      return { status: 200, data: [] };
    }
    if (method === 'GET' && url === '/devices/dev-1/interfaces/lte-1/status?getEdgeData=true') {
      return { status: 200, data: { deviceStatus: 'connected', status: {
        connectivity: true, simStatus: 'Ready', registrationNetworkState: { network: { state: 'registered' } },
        packetServiceState: { state: 'attached' },
      } } };
    }
    if (method === 'POST' && url === '/devices/dev-1/interfaces/lte-1/action') {
      return { status: 202, data: { id: 'job-1' } };
    }
    if (method === 'PUT' && url === `/devices/${DEVICE_ID}`) {
      currentDevice = { ...currentDevice, ...config.data };
      return { status: 200, data: currentDevice };
    }
    throw new Error(`Unexpected API call: ${method} ${url}`);
  });
}

async function renderInterfacesTab() {
  render(
    <MemoryRouter>
      <DeviceInfo />
    </MemoryRouter>
  );

  expect(await screen.findByText(/edge-machine-01/)).toBeInTheDocument();

  fireEvent.click(screen.getByText('Configuration'));
  fireEvent.click(screen.getByRole('button', { name: 'Interfaces' }));

  expect(await screen.findByText('eth0')).toBeInTheDocument();
  expect(screen.getByText('eth1')).toBeInTheDocument();
}

beforeEach(() => {
  vi.clearAllMocks();
  api.get.mockReset();
  delete window.__FLEXIWAN_SERVER_CONFIG__;
  clearSession();
  localStorage.setItem('token', 'test-token');
  alertSpy = vi.spyOn(window, 'alert').mockImplementation(() => {});
});

afterEach(() => {
  delete window.__FLEXIWAN_SERVER_CONFIG__;
  clearSession();
  alertSpy.mockRestore();
});

test('Type cell renders a select with WAN, LAN, TRUNK options and current type selected', async () => {
  stubDeviceApi();
  await renderInterfacesTab();

  const eth0Row = screen.getByText('eth0').closest('tr');
  const eth1Row = screen.getByText('eth1').closest('tr');

  const eth0Select = within(eth0Row).getByRole('combobox');
  const eth1Select = within(eth1Row).getByRole('combobox');

  const eth0Options = within(eth0Select).getAllByRole('option').map((opt) => opt.value);
  const eth1Options = within(eth1Select).getAllByRole('option').map((opt) => opt.value);

  expect(eth0Options).toEqual(['WAN', 'LAN', 'TRUNK']);
  expect(eth1Options).toEqual(['WAN', 'LAN', 'TRUNK']);
  expect(eth0Select.value).toBe('WAN');
  expect(eth0Select.selectedIndex).toBe(0);
  expect(eth1Select.value).toBe('LAN');
  expect(eth1Select.selectedIndex).toBe(1);
});

test('selecting TRUNK records a pending edit and Update Device sends one PUT with type TRUNK', async () => {
  const initialDevice = makeSampleDevice();
  stubDeviceApi(initialDevice);
  await renderInterfacesTab();

  const eth0Row = screen.getByText('eth0').closest('tr');
  const eth0Select = within(eth0Row).getByRole('combobox');

  fireEvent.change(eth0Select, { target: { value: 'TRUNK' } });
  expect(eth0Select.value).toBe('TRUNK');

  const putsBeforeSave = api.mock.calls.filter(([cfg]) => (cfg.method || 'GET').toUpperCase() === 'PUT');
  expect(putsBeforeSave).toHaveLength(0);

  fireEvent.click(screen.getByRole('button', { name: 'Update Device' }));

  await waitFor(() => {
    const putCalls = api.mock.calls.filter(([cfg]) => (cfg.method || 'GET').toUpperCase() === 'PUT');
    expect(putCalls).toHaveLength(1);
  });

  const putCalls = api.mock.calls.filter(([cfg]) => (cfg.method || 'GET').toUpperCase() === 'PUT');
  expect(putCalls).toHaveLength(1);
  expect(putCalls[0][0].url).toBe(`/devices/${DEVICE_ID}`);
  expect(putCalls[0][0].data).toEqual({
    name: initialDevice.name,
    description: initialDevice.description,
    isApproved: initialDevice.isApproved,
    interfaces: [
      { ...initialDevice.interfaces[0], type: 'TRUNK' },
      ...initialDevice.interfaces.slice(1),
    ],
  });

  const updatedEth0 = putCalls[0][0].data.interfaces.find((i) => i._id === 'iface-1');
  const unchangedEth1 = putCalls[0][0].data.interfaces.find((i) => i._id === 'iface-2');
  expect(updatedEth0.type).toBe('TRUNK');
  expect(unchangedEth1.type).toBe('LAN');
});

test('selecting LAN instead of WAN sends type LAN in the PUT body on Update Device', async () => {
  const initialDevice = makeSampleDevice();
  stubDeviceApi(initialDevice);
  await renderInterfacesTab();

  const eth0Row = screen.getByText('eth0').closest('tr');
  const eth0Select = within(eth0Row).getByRole('combobox');

  expect(eth0Select.value).toBe('WAN');
  fireEvent.change(eth0Select, { target: { value: 'LAN' } });
  expect(eth0Select.value).toBe('LAN');

  const putsBeforeSave = api.mock.calls.filter(([cfg]) => (cfg.method || 'GET').toUpperCase() === 'PUT');
  expect(putsBeforeSave).toHaveLength(0);

  fireEvent.click(screen.getByRole('button', { name: 'Update Device' }));

  await waitFor(() => {
    const putCalls = api.mock.calls.filter(([cfg]) => (cfg.method || 'GET').toUpperCase() === 'PUT');
    expect(putCalls).toHaveLength(1);
  });

  const putCalls = api.mock.calls.filter(([cfg]) => (cfg.method || 'GET').toUpperCase() === 'PUT');
  expect(putCalls).toHaveLength(1);
  expect(putCalls[0][0].url).toBe(`/devices/${DEVICE_ID}`);
  expect(putCalls[0][0].data).toEqual({
    name: initialDevice.name,
    description: initialDevice.description,
    isApproved: initialDevice.isApproved,
    interfaces: [
      { ...initialDevice.interfaces[0], type: 'LAN' },
      ...initialDevice.interfaces.slice(1),
    ],
  });

  const updatedEth0 = putCalls[0][0].data.interfaces.find((i) => i._id === 'iface-1');
  expect(updatedEth0.type).toBe('LAN');
});

test('failed device save preserves interface draft and reports failure without refreshing', async () => {
  api.mockImplementation(async (config) => {
    const method = (config.method || 'GET').toUpperCase();
    const url = config.url || '';
    if (method === 'GET' && (url === `/devices/${DEVICE_ID}` || url.startsWith(`/devices/${DEVICE_ID}?`))) {
      return { status: 200, data: makeSampleDevice() };
    }
    if (method === 'GET' && url === `/devices/${DEVICE_ID}/staticroutes`) return { status: 200, data: [] };
    if (method === 'PUT' && url === `/devices/${DEVICE_ID}`) {
      throw Object.assign(new Error('Request failed'), { response: { status: 500, data: { error: 'save rejected' } } });
    }
    throw new Error(`Unexpected API call: ${method} ${url}`);
  });
  await renderInterfacesTab();
  const eth0Select = within(screen.getByText('eth0').closest('tr')).getByRole('combobox');
  fireEvent.change(eth0Select, { target: { value: 'TRUNK' } });
  fireEvent.click(screen.getByRole('button', { name: 'Update Device' }));

  await waitFor(() => expect(alertSpy).toHaveBeenCalledWith('Update failed: save rejected'));
  expect(eth0Select.value).toBe('TRUNK');
  expect(api.mock.calls.some(([config]) => config.url?.startsWith(`/devices/${DEVICE_ID}?refresh=`))).toBe(false);
});

test('device info reads its access token from sessionStorage when configured', async () => {
  window.__FLEXIWAN_SERVER_CONFIG__ = { jwtInSessionStorage: true };
  setSessionToken('session-only-token');
  stubDeviceApi();
  render(
    <MemoryRouter>
      <DeviceInfo />
    </MemoryRouter>
  );
  expect(await screen.findByText(/edge-machine-01/)).toBeInTheDocument();
  expect(sessionStorage.getItem('token')).toBe('session-only-token');
  expect(localStorage.getItem('token')).toBeNull();
});

test('interface with type NONE shows NONE label with no option selected and choosing WAN sends type WAN in PUT', async () => {
  const initialDevice = makeSampleDevice();
  initialDevice.interfaces[0].type = 'NONE';
  stubDeviceApi(initialDevice);
  await renderInterfacesTab();

  const eth0Row = screen.getByText('eth0').closest('tr');
  const eth0Select = within(eth0Row).getByRole('combobox');
  const typeCell = eth0Select.closest('td');

  const eth0Options = within(eth0Select).getAllByRole('option').map((opt) => opt.value);
  expect(eth0Options).toEqual(['WAN', 'LAN', 'TRUNK']);
  expect(within(typeCell).getByText('NONE')).toBeInTheDocument();
  expect(eth0Select.selectedIndex).toBe(-1);
  expect(eth0Select.value).toBe('');

  fireEvent.change(eth0Select, { target: { value: 'WAN' } });
  expect(eth0Select.value).toBe('WAN');
  expect(eth0Select.selectedIndex).toBe(0);
  expect(within(typeCell).queryByText('NONE')).not.toBeInTheDocument();

  const putsBeforeSave = api.mock.calls.filter(([cfg]) => (cfg.method || 'GET').toUpperCase() === 'PUT');
  expect(putsBeforeSave).toHaveLength(0);

  fireEvent.click(screen.getByRole('button', { name: 'Update Device' }));

  await waitFor(() => {
    const putCalls = api.mock.calls.filter(([cfg]) => (cfg.method || 'GET').toUpperCase() === 'PUT');
    expect(putCalls).toHaveLength(1);
  });

  const putCalls = api.mock.calls.filter(([cfg]) => (cfg.method || 'GET').toUpperCase() === 'PUT');
  expect(putCalls).toHaveLength(1);
  expect(putCalls[0][0].url).toBe(`/devices/${DEVICE_ID}`);
  expect(putCalls[0][0].data).toEqual({
    name: initialDevice.name,
    description: initialDevice.description,
    isApproved: initialDevice.isApproved,
    interfaces: [
      { ...initialDevice.interfaces[0], type: 'WAN' },
      ...initialDevice.interfaces.slice(1),
    ],
  });
});

test('DeviceInfo.css .content-area-template no longer caps width at max-width: 56rem', () => {
  const cssPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'DeviceInfo.css');
  const cssContent = fs.readFileSync(cssPath, 'utf8');
  const ruleMatch = cssContent.match(/\.content-area-template\s*\{[^}]*\}/);

  expect(ruleMatch).not.toBeNull();
  expect(ruleMatch[0]).not.toMatch(/max-width\s*:\s*56rem/i);
  expect(ruleMatch[0]).toMatch(/position\s*:\s*relative/);
  expect(ruleMatch[0]).toMatch(/z-index\s*:\s*1/);
});

const parentId = 'pci:0000:00:08.00';
const vlan = {
  devId: 'vlan.101.pci:0000:00:08.00', parentDevId: parentId, vlanTag: '101',
  name: 'vlan101', type: 'LAN', IPv4: '10.0.101.1', IPv4Mask: '24',
  isAssigned: true, mtu: 1500, gateway: '', routing: 'NONE',
};

function deviceWithVlan(locked = false) {
  const device = makeSampleDevice();
  device.interfaces.push({ ...vlan, _id: 'iface-3', locked });
  return device;
}

const devicePuts = () => api.mock.calls.filter(([cfg]) => cfg.method === 'PUT');
const clickButton = (name, scope = screen) => fireEvent.click(scope.getByRole('button', { name }));
const changeField = (dialog, label, value) => fireEvent.change(dialog.getByLabelText(label), { target: { value } });

async function openVlanDialog() {
  clickButton('Add VLAN');
  const dialog = within(await screen.findByRole('dialog'));
  changeField(dialog, 'Parent Interface', parentId);
  changeField(dialog, 'VLAN ID', '101');
  changeField(dialog, 'IPv4 Address / Mask', '10.0.101.1/24');
  return dialog;
}

test('Add VLAN stages a LAN until Update Device and sends the split address without an _id', async () => {
  const device = makeSampleDevice();
  stubDeviceApi(device);
  await renderInterfacesTab();
  const dialog = await openVlanDialog();
  expect(dialog.getByLabelText('Name')).toHaveValue('vlan101');
  expect(dialog.getByLabelText('Type')).toHaveValue('LAN');
  clickButton('Add VLAN', dialog);
  expect(screen.getByText('VLAN 101')).toBeInTheDocument();
  expect(devicePuts()).toHaveLength(0);
  clickButton('Update Device');
  await waitFor(() => expect(devicePuts()).toHaveLength(1));
  expect(devicePuts()[0][0].data.interfaces).toEqual([...device.interfaces, vlan]);
});

test.each([
  ['0', /integer from 1 to 4094/],
  ['4095', /integer from 1 to 4094/],
  ['101', /already exists on the selected parent/],
])('rejects invalid or duplicate VLAN ID %s', async (tag, message) => {
  stubDeviceApi(deviceWithVlan());
  await renderInterfacesTab();
  const dialog = await openVlanDialog();
  changeField(dialog, 'VLAN ID', tag);
  clickButton('Add VLAN', dialog);
  expect(dialog.getByText(message)).toBeInTheDocument();
  expect(screen.queryByText('Pending')).not.toBeInTheDocument();
  expect(devicePuts()).toHaveLength(0);
});

test('confirmed VLAN removal stays local until Update Device omits the row', async () => {
  stubDeviceApi(deviceWithVlan());
  await renderInterfacesTab();
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
  try {
    clickButton(/Delete VLAN 101/);
    expect(confirm).toHaveBeenCalledOnce();
  } finally {
    confirm.mockRestore();
  }
  expect(screen.queryByText('VLAN 101')).not.toBeInTheDocument();
  expect(devicePuts()).toHaveLength(0);
  clickButton('Update Device');
  await waitFor(() => expect(devicePuts()).toHaveLength(1));
  expect(devicePuts()[0][0].data.interfaces).toEqual(makeSampleDevice().interfaces);
});

test('locked VLAN has no delete action', async () => {
  stubDeviceApi(deviceWithVlan(true));
  await renderInterfacesTab();
  expect(screen.getByText('VLAN 101')).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: /Delete VLAN/ })).not.toBeInTheDocument();
});

async function openInterface(name, device = makeSampleDevice()) {
  stubDeviceApi(device);
  await renderInterfacesTab();
  fireEvent.click(within(screen.getByText(name).closest('tr')).getByRole('button'));
  return within(await screen.findByRole('dialog'));
}

async function saveInterface(dialog, id) {
  clickButton('Save Locally', dialog);
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  expect(devicePuts()).toHaveLength(0);
  clickButton('Update Device');
  await waitFor(() => expect(devicePuts()).toHaveLength(1));
  const [request] = devicePuts()[0];
  expect(request.url).toBe('/devices/dev-1');
  return request.data.interfaces.find(iface => iface._id === id);
}

async function saveConfiguration(dialog, id) {
  return (await saveInterface(dialog, id)).configuration;
}

function stubLinkMonitors() {
  api.get.mockImplementation(async url => {
    if (url === '/linkmonitors') {
      return { data: [{ _id: 'lm-1', name: 'Primary ICMP', type: 'icmp' }] };
    }
    throw new Error(`Unexpected API call: GET ${url}`);
  });
}

test('selecting a link monitor sends its id on the assigned WAN', async () => {
  stubLinkMonitors();
  const dialog = await openInterface('eth0');
  const select = await dialog.findByLabelText('Link Monitor');
  expect(select).toHaveValue('');
  expect(within(select).getByRole('option', { name: 'Primary ICMP' })).toHaveValue('lm-1');
  changeField(dialog, 'Link Monitor', 'lm-1');
  expect(await saveInterface(dialog, 'iface-1')).toMatchObject({ linkMonitor: 'lm-1' });
});

test('editing the gateway preserves the selected WAN link monitor', async () => {
  stubLinkMonitors();
  const device = makeSampleDevice();
  device.interfaces[0].linkMonitor = 'lm-1';
  const dialog = await openInterface('eth0', device);
  expect(await dialog.findByLabelText('Link Monitor')).toHaveValue('lm-1');
  fireEvent.change(dialog.getByPlaceholderText('e.g. 192.168.1.254'), { target: { value: '198.51.100.2' } });
  expect(await saveInterface(dialog, 'iface-1')).toMatchObject({ linkMonitor: 'lm-1', gateway: '198.51.100.2' });
});

test('selecting default clears a WAN link monitor', async () => {
  stubLinkMonitors();
  const device = makeSampleDevice();
  device.interfaces[0].linkMonitor = 'lm-1';
  const dialog = await openInterface('eth0', device);
  const select = await dialog.findByLabelText('Link Monitor');
  changeField(dialog, 'Link Monitor', '');
  expect(select).toHaveValue('');
  expect(await saveInterface(dialog, 'iface-1')).toMatchObject({ linkMonitor: null });
});

test('LAN edits do not load or show link monitors', async () => {
  stubLinkMonitors();
  const dialog = await openInterface('eth1');
  expect(api.get).not.toHaveBeenCalledWith('/linkmonitors');
  expect(dialog.queryByLabelText('Link Monitor')).not.toBeInTheDocument();
});

function stubQosPolicies() {
  api.get.mockImplementation(async url => {
    if (url === '/linkmonitors') return { data: [] };
    if (url === '/qosPolicies') return { data: [{ _id: 'qos-1', name: 'WAN Shaper' }] };
    throw new Error(`Unexpected API call: GET ${url}`);
  });
}

test('selecting a QoS policy sends its id on the assigned WAN', async () => {
  stubQosPolicies();
  const dialog = await openInterface('eth0');
  const select = await dialog.findByLabelText('QoS Policy');
  expect(select).toHaveValue('');
  expect(within(select).getByRole('option', { name: 'WAN Shaper' })).toHaveValue('qos-1');
  changeField(dialog, 'QoS Policy', 'qos-1');
  expect(await saveInterface(dialog, 'iface-1')).toMatchObject({ qosPolicy: 'qos-1' });
});

test('editing the gateway preserves the selected WAN QoS policy', async () => {
  stubQosPolicies();
  const device = makeSampleDevice();
  device.interfaces[0].qosPolicy = 'qos-1';
  const dialog = await openInterface('eth0', device);
  expect(await dialog.findByLabelText('QoS Policy')).toHaveValue('qos-1');
  fireEvent.change(dialog.getByPlaceholderText('e.g. 192.168.1.254'), { target: { value: '198.51.100.2' } });
  expect(await saveInterface(dialog, 'iface-1')).toMatchObject({ qosPolicy: 'qos-1', gateway: '198.51.100.2' });
});

test('selecting None clears a WAN QoS policy', async () => {
  stubQosPolicies();
  const device = makeSampleDevice();
  device.interfaces[0].qosPolicy = 'qos-1';
  const dialog = await openInterface('eth0', device);
  const select = await dialog.findByLabelText('QoS Policy');
  changeField(dialog, 'QoS Policy', '');
  expect(select).toHaveValue('');
  expect(await saveInterface(dialog, 'iface-1')).toMatchObject({ qosPolicy: null });
});

test('LAN edits do not load or show QoS policies', async () => {
  stubQosPolicies();
  const dialog = await openInterface('eth1');
  expect(api.get).not.toHaveBeenCalledWith('/qosPolicies');
  expect(dialog.queryByLabelText('QoS Policy')).not.toBeInTheDocument();
});

test('PPPoE row locks type and addressing while allowing assignment', async () => {
  stubDeviceApi();
  await renderInterfacesTab();
  const row = within(screen.getByText('(PPPoE)').closest('tr'));
  expect(row.getByRole('combobox')).toBeDisabled();
  expect(row.getByPlaceholderText('IP/Mask')).toBeDisabled();
  expect(row.getByPlaceholderText('Gateway')).toBeDisabled();
  expect(row.getByRole('checkbox')).toBeEnabled();
});

test('PPPoE dialog explains Linux management and locks addressing and metric', async () => {
  const dialog = await openInterface('ppp0');
  expect(dialog.getByRole('alert')).toHaveTextContent(/Linux PPPoE configuration/);
  expect(dialog.getByPlaceholderText('e.g. 192.168.1.1/24')).toBeDisabled();
  expect(dialog.getByPlaceholderText('e.g. 24')).toBeDisabled();
  expect(dialog.getByPlaceholderText('e.g. 192.168.1.254')).toBeDisabled();
  expect(dialog.getByDisplayValue('42')).toBeDisabled();
  expect(dialog.getByRole('combobox')).toBeEnabled();
  expect(dialog.getByRole('spinbutton')).toBeEnabled();
});

test('LTE requires APN even when disabled and stages all six fields for Update Device', async () => {
  const dialog = await openInterface('wwan0');
  clickButton('Save Locally', dialog);
  expect(dialog.getByRole('alert')).toHaveTextContent('APN is required');
  changeField(dialog, 'APN', 'internet');
  fireEvent.click(dialog.getByLabelText('Enable LTE'));
  expect(await saveConfiguration(dialog, 'lte-1')).toEqual({
    enable: true, apn: 'internet', auth: '', user: '', password: '', pin: '',
  });
});

test('LTE fetches edge status and displays nested network data safely', async () => {
  const dialog = await openInterface('wwan0');
  expect(await dialog.findByText('Connectivity: Yes')).toBeInTheDocument();
  expect(api).toHaveBeenCalledWith(expect.objectContaining({
    method: 'GET', url: '/devices/dev-1/interfaces/lte-1/status?getEdgeData=true',
  }));
  expect(dialog.getByText('SIM status: Ready')).toBeInTheDocument();
  expect(dialog.getByText(/registered/)).toBeInTheDocument();
  expect(dialog.queryByText(/undefined|\[object Object\]/)).toBeNull();
});

test('confirmed LTE reset posts a reset job and shows its id', async () => {
  const dialog = await openInterface('wwan0');
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
  try {
    clickButton('Reset Modem', dialog);
    expect(confirm).toHaveBeenCalledWith('Reset the LTE modem on this interface?');
    expect(await dialog.findByText(/Reset LTE modem job queued.*job-1/)).toBeInTheDocument();
    expect(api).toHaveBeenCalledWith(expect.objectContaining({
      method: 'POST', url: '/devices/dev-1/interfaces/lte-1/action', data: { op: 'reset' },
    }));
  } finally {
    confirm.mockRestore();
  }
});

test('WiFi validates SSID and regional channels despite status failure and normalizes the disabled band', async () => {
  const dialog = await openInterface('wlan0');
  expect(await dialog.findByText('Live status unavailable')).toBeInTheDocument();
  expect(dialog.getByLabelText('Enable 5GHz')).not.toBeChecked();
  fireEvent.click(dialog.getByLabelText('Enable 2.4GHz'));
  clickButton('Save Locally', dialog);
  expect(dialog.getByRole('alert')).toHaveTextContent('SSID is required');
  const band = within(dialog.getByLabelText('Enable 2.4GHz').closest('fieldset'));
  changeField(band, 'SSID', 'Branch');
  changeField(band, 'Password', 'password');
  changeField(band, 'Operation mode', 'n');
  changeField(band, 'Region', 'US');
  changeField(band, 'Channel', '12');
  clickButton('Save Locally', dialog);
  expect(dialog.getByRole('alert')).toHaveTextContent(/0 and 11/);
  changeField(band, 'Channel', '11');
  expect(await saveConfiguration(dialog, 'wifi-1')).toEqual({
    '2.4GHz': {
      enable: true, ssid: 'Branch', password: 'password', operationMode: 'n', channel: '11',
      bandwidth: '20', securityMode: 'wpa2-psk', hideSsid: false, encryption: 'aes-ccmp', region: 'US',
    },
    '5GHz': {
      enable: false, ssid: '', password: '', operationMode: '', channel: '0',
      bandwidth: '20', securityMode: '', hideSsid: false, encryption: 'aes-ccmp', region: '',
    },
  });
});

test('legacy WEP fails password validation and even a valid length cannot bypass the security mode allow-list', async () => {
  const device = makeSampleDevice();
  device.interfaces[3].configuration = {
    '5GHz': { enable: true, ssid: 'Legacy', password: 'abcd', securityMode: 'wep', operationMode: 'ac', region: 'DE' },
  };
  const dialog = await openInterface('wlan0', device);
  clickButton('Save Locally', dialog);
  expect(dialog.getByRole('alert')).toHaveTextContent('Invalid WEP password');
  fireEvent.change(dialog.getByDisplayValue('abcd'), { target: { value: 'abcde' } });
  clickButton('Save Locally', dialog);
  expect(dialog.getByRole('alert')).toHaveTextContent('5GHz: Choose a supported security mode.');
});
