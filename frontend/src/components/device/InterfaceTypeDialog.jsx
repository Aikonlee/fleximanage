import React, { useEffect, useState } from 'react';
import { Alert, Badge, Button, Col, Form, Modal, Row } from 'react-bootstrap';
import PermissionButton from '../common/PermissionButton';

const bands = ['2.4GHz', '5GHz'];
const modes = ['b', 'g', 'n', 'a', 'ac'];
const securityModes = ['open', 'wpa-psk', 'wpa2-psk'];
const authModes = ['MSCHAPV2', 'PAP', 'CHAP'];
// Keep in sync with backend/utils/wifi-channels.js.
const low = [36, 40, 44, 48];
const high = [149, 153, 157, 161];
const all = [...low, ...high, 165];
const channels = { US: all, AU: all, NO: all, DE: low, TW: high, CN: [...high, 165], KR: high, JP: low };
const regions = { '2.4GHz': ['AU', 'CN', 'DE', 'JP', 'RU', 'TW', 'US'], '5GHz': Object.keys(channels) };

function wifiBand(source = {}) {
  return {
    enable: !!source.enable, ssid: source.ssid ?? '', password: source.password ?? '',
    operationMode: source.operationMode ?? '', channel: String(source.channel ?? '0'),
    bandwidth: '20', securityMode: source.securityMode || 'wpa2-psk',
    hideSsid: !!source.hideSsid, encryption: 'aes-ccmp', region: source.region ?? '',
  };
}

function validateBand(band, { ssid, password, operationMode, securityMode, region, channel }) {
  if (!ssid) return 'SSID is required.';
  // Legacy WEP passwords have a format check, but Joi excludes WEP from allowed modes.
  if (securityMode === 'wep' && !/^([a-z0-9]{5}|[a-z0-9]{13}|[a-z0-9]{16})$/.test(password)) {
    return 'Invalid WEP password. Choose a supported security mode.';
  }
  if (!securityModes.includes(securityMode)) return 'Choose a supported security mode.';
  if (securityMode !== 'open' && password.length < 8) return 'Password must contain at least 8 characters.';
  if (!modes.includes(operationMode)) return 'Select an operation mode.';
  if (!regions[band].includes(region)) return 'Select a region.';
  if (!/^\d+$/.test(channel)) return 'Channel must contain digits only.';
  const number = Number(channel);
  if (band === '2.4GHz') {
    const max = ['US', 'TW'].includes(region) ? 11 : 13;
    if (number > max) return `Channel must be between 0 and ${max} for ${region}.`;
  } else if (number && !channels[region].includes(number)) {
    return `Valid channels for ${region} are 0, ${channels[region].join(', ')}.`;
  }
}

function Fields({ band, value, onChange }) {
  const id = band || 'lte';
  function field(key, label, options) {
    const props = { value: value[key], onChange: e => onChange(key, e.target.value) };
    return (
      <Form.Group className="mb-2" controlId={id + key}>
        <Form.Label>{label}</Form.Label>
        {options ? (
          <Form.Select {...props}>
            <option value="">{key === 'auth' ? 'None' : 'Select…'}</option>
            {value[key] && !options.includes(value[key]) && <option disabled value={value[key]}>{value[key]} (unsupported)</option>}
            {options.map(option => <option key={option}>{option}</option>)}
          </Form.Select>
        ) : <Form.Control {...props} type={['password', 'pin'].includes(key) ? 'password' : 'text'} />}
      </Form.Group>
    );
  }
  function check(key, label) {
    return <Form.Check className="mb-2" id={id + key} label={label} checked={value[key]}
      onChange={e => onChange(key, e.target.checked)} />;
  }
  return (
    <fieldset>
      {check('enable', band ? `Enable ${band}` : 'Enable LTE')}
      {band ? (
        <fieldset disabled={!value.enable}>
          {field('ssid', 'SSID')}
          {field('securityMode', 'Security mode', securityModes)}
          {field('password', 'Password')}
          {field('operationMode', 'Operation mode', modes)}
          {field('region', 'Region', regions[band])}
          {field('channel', 'Channel')}
          {check('hideSsid', 'Hide SSID')}
        </fieldset>
      ) : (
        <Row>
          <Col md={6}>{field('apn', 'APN')}{field('auth', 'Authentication', authModes)}{field('user', 'User')}</Col>
          <Col md={6}>{field('password', 'Password')}{field('pin', 'PIN')}</Col>
        </Row>
      )}
    </fieldset>
  );
}

function display(value) {
  if (value == null || value === '') return '—';
  return typeof value === 'object' ? JSON.stringify(value) : String(value);
}

function LiveStatus({ apiCall, path, lte }) {
  const [status, setStatus] = useState(undefined);
  useEffect(() => {
    let active = true;
    apiCall(`${path}/status?getEdgeData=true`).then(({ data, ok }) => {
      if (active) setStatus(ok === false || data?.error || data?.deviceStatus === 'disconnected' ? null : data?.status ?? null);
    }).catch(() => { if (active) setStatus(null); });
    return () => { active = false; };
  }, [apiCall, path]);

  if (status === undefined) return <p>Loading status…</p>;
  if (!status) return <p className="text-muted">Live status unavailable</p>;
  if (lte) {
    const connected = status.connectivity;
    return (
      <div className="small">
        <div>Connectivity: {typeof connected === 'boolean' ? (connected ? 'Yes' : 'No') : display(connected)}</div>
        <div>SIM status: {display(status.simStatus)}</div>
        <div>Connection state: {display(status.connectionState)}</div>
        <div>Registration network state: {display(status.registrationNetworkState)}</div>
        <div>Packet service state: {display(status.packetServiceState)}</div>
        {status.phoneNumber && <div>Phone number: {display(status.phoneNumber)}</div>}
      </div>
    );
  }
  const clients = Array.isArray(status.clients) ? status.clients : null;
  return (
    <div className="small">
      <div>Access point: {display(status.accessPointStatus)}</div>
      <div>Clients: {display(clients?.length)}</div>
      <ul>{clients?.slice(0, 5).map((client, index) => (
        <li key={index}>{[client?.mac ?? client?.macAddress, client?.name].filter(Boolean).map(display).join(' · ') || display(client)}</li>
      ))}</ul>
    </div>
  );
}

function ResetModem({ path, apiCall }) {
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState(null);
  async function reset() {
    if (!window.confirm('Reset the LTE modem on this interface?')) return;
    setBusy(true);
    setResult(null);
    try {
      const { data, ok } = await apiCall(`${path}/action`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ op: 'reset' }),
      });
      if (ok === false) throw new Error(data?.error || 'Reset failed');
      setResult({ variant: 'success', message: 'Reset LTE modem job queued' + (data?.id ? ` (${display(data.id)})` : '') });
    } catch (error) {
      setResult({ variant: 'danger', message: display(error.response?.data?.error ?? error.message ?? 'Reset failed') });
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="mt-3">
      <PermissionButton permKey="devices" method="post" variant="outline-warning" disabled={busy} onClick={reset}>Reset Modem</PermissionButton>
      {result && <Alert className="mt-2" variant={result.variant}>{result.message}</Alert>}
    </div>
  );
}

export default function InterfaceTypeDialog({ deviceId, editingInterface, handleInterfaceEdit, interfaceChanges, setEditingInterface, apiCall }) {
  const lte = editingInterface.deviceType === 'lte';
  const path = `/devices/${deviceId}/interfaces/${editingInterface._id}`;
  const [error, setError] = useState('');
  const [draft, setDraft] = useState(() => {
    const source = interfaceChanges[editingInterface._id]?.configuration ?? editingInterface.configuration ?? {};
    if (!lte) return Object.fromEntries(bands.map(band => [band, wifiBand(source[band])]));
    return {
      enable: !!source.enable, apn: source.apn ?? '', auth: source.auth ?? '',
      user: source.user ?? '', password: source.password ?? '', pin: source.pin ?? '',
    };
  });
  const close = () => setEditingInterface(null);
  function save() {
    const config = { ...draft };
    if (lte) {
      if (!draft.apn.trim()) return setError('APN is required.');
      if (draft.auth && !authModes.includes(draft.auth)) return setError('Select a supported authentication method.');
    } else {
      for (const band of bands) {
        if (!draft[band].enable) {
          config[band] = { ...wifiBand(), securityMode: '', hideSsid: draft[band].hideSsid };
          continue;
        }
        const message = validateBand(band, draft[band]);
        if (message) return setError(`${band}: ${message}`);
      }
    }
    handleInterfaceEdit(editingInterface, 'configuration', config);
    close();
  }
  return (
    <Modal show centered size="lg" onHide={close}>
      <Modal.Header closeButton>
        <Modal.Title>Edit {editingInterface.name} <Badge bg="secondary">{lte ? 'LTE' : 'WiFi'}</Badge></Modal.Title>
      </Modal.Header>
      <Modal.Body>
        <h6>Configuration (saved to flexiManage)</h6>
        <p className="small text-muted">Save locally, then select Update Device to submit your changes.</p>
        {lte ? <Fields value={draft} onChange={(key, value) => setDraft({ ...draft, [key]: value })} /> : (
          <Row>{bands.map(band => (
            <Col key={band} md={6}>
              <Fields band={band} value={draft[band]} onChange={(key, value) =>
                setDraft({ ...draft, [band]: { ...draft[band], [key]: value } })} />
            </Col>
          ))}</Row>
        )}
        {error && <Alert variant="danger">{error}</Alert>}
        <hr />
        <h6>Live device status</h6>
        <LiveStatus apiCall={apiCall} path={path} lte={lte} />
        {lte && <ResetModem path={path} apiCall={apiCall} />}
      </Modal.Body>
      <Modal.Footer>
        <Button variant="secondary" onClick={close}>Cancel</Button>
        <PermissionButton permKey="devices" method="put" variant="primary" onClick={save}>Save Locally</PermissionButton>
      </Modal.Footer>
    </Modal>
  );
}
