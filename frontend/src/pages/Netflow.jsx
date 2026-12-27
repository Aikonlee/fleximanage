import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Alert, Button, Card, Form, Table } from 'react-bootstrap';
import api from '../services/api';
import { useAuth } from '../auth/AuthContext';
import { getFlows, getSettings, saveSettings, toIsoMs } from '../api/netflow';
import PageHeader from '../components/common/PageHeader';

const localInputValue = (date) => {
  const offset = date.getTimezoneOffset() * 60000;
  return new Date(date.getTime() - offset).toISOString().slice(0, 16);
};

const deviceList = (response) => {
  const data = response?.data;
  if (Array.isArray(data)) return data;
  if (Array.isArray(data?.devices)) return data.devices;
  if (Array.isArray(data?.items)) return data.items;
  return [];
};

const errorCode = (error) => error?.response?.data?.errorCode || error?.response?.data?.code;

function Netflow() {
  const { can } = useAuth();
  const canEdit = can('netflow', 'put');
  const [devices, setDevices] = useState([]);
  const [deviceId, setDeviceId] = useState('');
  const [deviceError, setDeviceError] = useState(null);
  const [settings, setSettings] = useState(null);
  const [settingsError, setSettingsError] = useState(null);
  const [settingsWarning, setSettingsWarning] = useState('');
  const [form, setForm] = useState(null);
  const [settingsValidation, setSettingsValidation] = useState('');
  const [saving, setSaving] = useState(false);
  const [from, setFrom] = useState(() => localInputValue(new Date(Date.now() - 60 * 60 * 1000)));
  const [to, setTo] = useState(() => localInputValue(new Date()));
  const [limit, setLimit] = useState('100');
  const [flows, setFlows] = useState([]);
  const [nextCursor, setNextCursor] = useState(null);
  const [flowsError, setFlowsError] = useState(null);
  const [flowsValidation, setFlowsValidation] = useState('');
  const [loadingFlows, setLoadingFlows] = useState(false);
  const [flowsLoaded, setFlowsLoaded] = useState(false);
  const settingsRequest = useRef(0);
  const flowsRequest = useRef(0);

  useEffect(() => {
    let active = true;
    api.get('/devices?response=detailed').then(response => {
      if (!active) return;
      const list = deviceList(response);
      setDevices(list);
      setDeviceId(list[0]?._id || list[0]?.id || '');
    }).catch(error => {
      if (active) setDeviceError(error);
    });
    return () => {
      active = false;
      settingsRequest.current += 1;
      flowsRequest.current += 1;
    };
  }, []);

  const loadSettings = useCallback(async (id = deviceId) => {
    if (!id) return;
    const requestId = ++settingsRequest.current;
    setSettingsError(null);
    setSettingsWarning('');
    setSettings(null);
    setForm(null);
    try {
      const response = await getSettings(id);
      if (requestId !== settingsRequest.current) return;
      const data = response.data;
      setSettings(data);
      setForm({
        enabled: Boolean(data.enabled),
        collectorIp: data.collectorIp || '',
        collectorPort: data.collectorPort ?? '',
        version: String(data.version ?? 9)
      });
    } catch (error) {
      if (requestId === settingsRequest.current) setSettingsError(error);
    }
  }, [deviceId]);

  useEffect(() => {
    if (deviceId) loadSettings(deviceId);
    else {
      setSettings(null);
      setForm(null);
    }
  }, [deviceId, loadSettings]);

  const validateSettings = () => {
    if (form.enabled && !form.collectorIp.trim()) {
      setSettingsValidation('Collector IP is required when export is enabled.');
      return false;
    }
    if (form.collectorPort !== '' &&
        (!Number.isInteger(Number(form.collectorPort)) || Number(form.collectorPort) < 1 || Number(form.collectorPort) > 65535)) {
      setSettingsValidation('Collector port must be an integer from 1 to 65535.');
      return false;
    }
    if (form.enabled && (form.collectorPort === '' || !Number.isInteger(Number(form.collectorPort)) ||
        Number(form.collectorPort) < 1 || Number(form.collectorPort) > 65535)) {
      setSettingsValidation('Collector port must be an integer from 1 to 65535.');
      return false;
    }
    setSettingsValidation('');
    return true;
  };

  const handleSave = async (event) => {
    event.preventDefault();
    if (!form || !settings || !validateSettings()) return;
    setSaving(true);
    setSettingsWarning('');
    try {
      await saveSettings(deviceId, {
        enabled: form.enabled,
        collectorIp: form.collectorIp,
        collectorPort: form.collectorPort === '' ? '' : Number(form.collectorPort),
        version: Number(form.version),
        revision: settings.revision
      });
      await loadSettings(deviceId);
    } catch (error) {
      if (error?.response?.status === 409 && errorCode(error) === 'REVISION_CONFLICT') {
        setSettingsWarning('Settings changed since they were loaded. Review the latest settings and retry.');
        await loadSettings(deviceId);
        setSettingsWarning('Settings changed since they were loaded. Review the latest settings and retry.');
      } else if (error?.response?.status === 409 && errorCode(error) === 'EXPORT_UNAVAILABLE') {
        setSettingsWarning('Enabling export is not yet available; device agent support is pending.');
      } else {
        setSettingsError(error);
      }
    } finally {
      setSaving(false);
    }
  };

  const requestFlows = useCallback(async (cursor, append = false) => {
    const fromDate = new Date(from);
    const toDate = new Date(to);
    const span = toDate.getTime() - fromDate.getTime();
    if (!Number.isFinite(fromDate.getTime()) || !Number.isFinite(toDate.getTime()) ||
        span <= 0 || span > 24 * 60 * 60 * 1000) {
      setFlowsValidation('Choose a valid time range greater than zero and no longer than 24 hours.');
      return;
    }
    setFlowsValidation('');
    const requestId = ++flowsRequest.current;
    setLoadingFlows(true);
    setFlowsError(null);
    if (!append) {
      setFlows([]);
      setNextCursor(null);
      setFlowsLoaded(false);
    }
    const params = { from: toIsoMs(fromDate), to: toIsoMs(toDate), limit: Number(limit) };
    if (cursor) params.cursor = cursor;
    try {
      const response = await getFlows(deviceId, params);
      if (requestId !== flowsRequest.current) return;
      setFlows(previous => append ? [...previous, ...response.data.items] : response.data.items);
      setNextCursor(response.data.nextCursor);
      setFlowsLoaded(true);
    } catch (error) {
      if (requestId === flowsRequest.current) setFlowsError(error);
    } finally {
      if (requestId === flowsRequest.current) setLoadingFlows(false);
    }
  }, [deviceId, from, to, limit]);

  const autoLoadedSettings = useRef(null);
  useEffect(() => {
    if (!settings || (autoLoadedSettings.current?.deviceId === deviceId &&
        autoLoadedSettings.current.settings === settings)) return;
    autoLoadedSettings.current = { deviceId, settings };
    requestFlows(null);
  }, [settings, deviceId, requestFlows]);

  const settingsDisabled = settingsError?.response?.status === 404;

  return (
    <>
      <PageHeader title="NetFlow"
        breadcrumb={[{ label: 'Home', path: '/home' }, { label: 'Dashboards' }, { label: 'NetFlow' }]}
        actions={null} />
      {deviceError && <Alert variant="danger">Unable to load devices. <Button variant="link" onClick={() => window.location.reload()}>Retry</Button></Alert>}
      {!deviceError && devices.length === 0 && <Alert variant="info">No devices are available.</Alert>}
      {devices.length > 0 && (
        <Form.Group className="mb-3">
          <Form.Label htmlFor="netflow-device">Device</Form.Label>
          <Form.Select id="netflow-device" value={deviceId} onChange={event => {
            setDeviceId(event.target.value);
            setFlows([]);
            setNextCursor(null);
            setFlowsLoaded(false);
            setFlowsError(null);
          }}>
            {devices.map(device => {
              const id = device._id || device.id;
              return <option key={id} value={id}>{device.name || device.hostname || id}</option>;
            })}
          </Form.Select>
        </Form.Group>
      )}
      {settingsDisabled && <Alert variant="info">NetFlow export is disabled on this server.</Alert>}
      {settingsError && !settingsDisabled && (
        <Alert variant="danger">
          Unable to load NetFlow settings.
          <Button variant="link" onClick={() => loadSettings()}>Retry</Button>
        </Alert>
      )}
      {settingsWarning && <Alert variant="warning">{settingsWarning}</Alert>}
      {settings && form && (
        <Card className="mb-4">
          <Card.Header>NetFlow settings</Card.Header>
          <Card.Body>
            <dl className="row">
              {[
                ['State', settings.state], ['Enabled', String(Boolean(settings.enabled))],
                ['Collector IP', settings.collectorIp], ['Collector port', settings.collectorPort],
                ['Version', settings.version], ['Revision', settings.revision],
                ['Applied revision', settings.appliedRevision], ['Error code', settings.errorCode]
              ].map(([label, value]) => <React.Fragment key={label}>
                <dt className="col-sm-3">{label}</dt><dd className="col-sm-9">{value ?? '—'}</dd>
              </React.Fragment>)}
            </dl>
            <Form onSubmit={handleSave}>
              <Form.Check className="mb-3" type="checkbox" label="Enable export" checked={form.enabled} disabled={!canEdit}
                onChange={event => setForm({ ...form, enabled: event.target.checked })} />
              <Form.Group className="mb-3">
                <Form.Label htmlFor="collector-ip">Collector IP</Form.Label>
                <Form.Control id="collector-ip" value={form.collectorIp} disabled={!canEdit}
                  onChange={event => setForm({ ...form, collectorIp: event.target.value })} />
              </Form.Group>
              <Form.Group className="mb-3">
                <Form.Label htmlFor="collector-port">Collector port</Form.Label>
                <Form.Control id="collector-port" type="number" value={form.collectorPort} disabled={!canEdit}
                  onChange={event => setForm({ ...form, collectorPort: event.target.value })} />
              </Form.Group>
              <Form.Group className="mb-3">
                <Form.Label htmlFor="netflow-version">Version</Form.Label>
                <Form.Select id="netflow-version" value={form.version} disabled={!canEdit}
                  onChange={event => setForm({ ...form, version: event.target.value })}>
                  {[5, 9, 10].map(version => <option key={version} value={version}>{version}</option>)}
                </Form.Select>
              </Form.Group>
              {settingsValidation && <Alert variant="danger">{settingsValidation}</Alert>}
              <Button type="submit" disabled={!canEdit || saving}>{saving ? 'Saving…' : 'Save'}</Button>
            </Form>
          </Card.Body>
        </Card>
      )}
      {settings && (
        <Card>
          <Card.Header>Flows</Card.Header>
          <Card.Body>
            <div className="d-flex flex-wrap gap-3 align-items-end mb-3">
              <Form.Group><Form.Label htmlFor="flows-from">From</Form.Label><Form.Control id="flows-from" type="datetime-local" value={from} onChange={event => setFrom(event.target.value)} /></Form.Group>
              <Form.Group><Form.Label htmlFor="flows-to">To</Form.Label><Form.Control id="flows-to" type="datetime-local" value={to} onChange={event => setTo(event.target.value)} /></Form.Group>
              <Form.Group><Form.Label htmlFor="flows-limit">Limit</Form.Label><Form.Select id="flows-limit" value={limit} onChange={event => setLimit(event.target.value)}>
                {[50, 100, 250].map(value => <option key={value} value={value}>{value}</option>)}
              </Form.Select></Form.Group>
              <Button onClick={() => requestFlows(null)} disabled={loadingFlows}>{loadingFlows ? 'Loading…' : 'Load / Refresh'}</Button>
            </div>
            {flowsValidation && <Alert variant="danger">{flowsValidation}</Alert>}
            {flowsError && <Alert variant="danger">Unable to load flows. <Button variant="link" onClick={() => requestFlows(null)}>Retry</Button></Alert>}
            {flows.length > 0 ? (
              <Table responsive>
                <thead><tr><th>Received at</th><th>Version</th><th>Source</th><th>Destination</th><th>Protocol</th><th>Bytes</th><th>Packets</th></tr></thead>
                <tbody>{flows.map(flow => <tr key={flow.id}>
                  <td>{flow.receivedAt}</td><td>{flow.version}</td>
                  <td>{flow.srcIp}:{flow.srcPort}</td><td>{flow.dstIp}:{flow.dstPort}</td>
                  <td>{flow.protocol}</td><td>{flow.bytes}</td><td>{flow.packets}</td>
                </tr>)}</tbody>
              </Table>
            ) : flowsLoaded && !flowsError && nextCursor === null && <p>No flows in the selected time range.</p>}
            {nextCursor && <Button variant="secondary" onClick={() => requestFlows(nextCursor, true)} disabled={loadingFlows}>Load more</Button>}
          </Card.Body>
        </Card>
      )}
    </>
  );
}

export default Netflow;
