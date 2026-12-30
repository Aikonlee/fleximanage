import PermissionButton from '../components/common/PermissionButton';
import React, { useCallback, useEffect, useState } from 'react';
import { Alert, Button, Form, Modal, Table, Row, Col } from 'react-bootstrap';
import { FaStore, FaTrash } from 'react-icons/fa';
import { useAuth } from '../auth/AuthContext';
import api from '../services/api';
import PageHeader from '../components/common/PageHeader';
import StatusBadge from '../components/common/StatusBadge';
import './AppStore.css';

const AppStore = () => {
  const { can } = useAuth();
  const canPost = can('applications', 'post');
  const [deviceAction, setDeviceAction] = useState(null);
  const [queued, setQueued] = useState(null);
  const [catalog, setCatalog] = useState([]);
  const [purchased, setPurchased] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [selectedId, setSelectedId] = useState(null);
  const selected = purchased.find(p => p._id === selectedId);
  const [busyId, setBusyId] = useState(null);

  const fetchData = useCallback(async () => {
    try {
      const [catalogRes, purchasedRes] = await Promise.all([
        api.get('/appstore'),
        api.get('/appstore/purchased'),
      ]);
      setCatalog(catalogRes.data || []);
      setPurchased(purchasedRes.data || []);
      setError(null);
    } catch (err) {
      setError(err.response?.data?.error || err.message || 'Failed to fetch applications');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { fetchData(); }, [fetchData]);

  const isPurchased = (appId) => purchased.some((p) => (p.app?._id || p.app) === appId);

  const handlePurchase = async (app) => {
    if (!window.confirm(`Install "${app.name}" for this organization?`)) return;
    setBusyId(app._id);
    try {
      await api.post(`/appstore/purchase/${app._id}`);
      await fetchData();
    } catch (err) {
      setError(err.response?.data?.error || err.message || 'Failed to add application');
    } finally {
      setBusyId(null);
    }
  };

  const handleUninstall = async (purchasedApp) => {
    if (!window.confirm('Remove this application from your organization?')) return;
    setBusyId(purchasedApp._id);
    try {
      await api.delete(`/appstore/purchased/${purchasedApp._id}`);
      await fetchData();
    } catch (err) {
      setError(err.response?.data?.error || err.message || 'Failed to remove application');
    } finally {
      setBusyId(null);
    }
  };

  if (loading) return <div className="page-container"><p className="text-muted">Loading...</p></div>;

  return (
    <div className="page-container">
      {canPost && deviceAction && (
        <DeviceActionModal {...deviceAction} onClose={() => setDeviceAction(null)}
          onQueued={() => {
            setQueued(deviceAction);
            setDeviceAction(null);
            fetchData();
          }} />
      )}
      {selected && (
        <NtopngModal app={selected} onClose={() => setSelectedId(null)}
          onSaved={updated => setPurchased(items => items.map(item => item._id === selectedId ? updated : item))}
        />
      )}
      <PageHeader
        breadcrumb={[{ label: 'Home', path: '/home' }, { label: 'App Store' }]}
        title="App Store"
      />
      {error && <Alert variant="danger" onClose={() => setError(null)} dismissible>{error}</Alert>}

      {queued && purchased.some(p => p._id === queued.appId) && (
        <Alert variant="success" dismissible onClose={() => setQueued(null)}>
          <p>{queued.action === 'install' ? 'Install' : 'Uninstall'} job queued.</p>
          <h6>Device status (observed)</h6>
          <DeviceStatus path={`/appstore/purchased/${queued.appId}`} />
        </Alert>
      )}
      <h6 className="fw-bold mb-2">Installed Applications</h6>
      {purchased.length === 0 ? (
        <div className="app-empty-card mb-4">No applications installed yet.</div>
      ) : (
        <Row className="mb-4">
          {purchased.map((p) => (
            <Col md={4} key={p._id} className="mb-3">
              <div className="app-card">
                <div className="d-flex justify-content-between align-items-start">
                  <div>
                    <h6 className="fw-bold mb-1">{p.app?.name || (p.appStoreApp?.identifier === 'com.flexiwan.monitorntop' && p.appStoreApp.name) || 'Application'}</h6>
                    <div className="text-muted small">v{p.installedVersion || '-'}</div>
                  </div>
                  <StatusBadge status={p.status || 'running'} label={p.status || 'installed'} />
                </div>
                {p.appStoreApp?.identifier === 'com.flexiwan.monitorntop' && (
                  <>
                    <Button variant="outline-primary" size="sm" className="mt-3 me-2" onClick={() => setSelectedId(p._id)}>
                      Configure
                    </Button>
                    {canPost && ['install', 'uninstall'].map(action => (
                      <PermissionButton key={action} permKey="applications" method="post"
                        variant={action === 'install' ? 'outline-primary' : 'outline-danger'}
                        size="sm" className="mt-3 me-2" disabled={busyId === p._id}
                        onClick={() => {
                          setQueued(null);
                          setDeviceAction({ appId: p._id, action });
                        }}>
                        {action === 'install' ? 'Install on device' : 'Remove from device'}
                      </PermissionButton>
                    ))}
                  </>
                )}
                <PermissionButton permKey="applications" method="delete" variant="outline-danger" size="sm" className="mt-3" disabled={busyId === p._id} onClick={() => handleUninstall(p)}>
                  <FaTrash className="me-1" /> Remove
                </PermissionButton>
              </div>
            </Col>
          ))}
        </Row>
      )}

      <h6 className="fw-bold mb-2">Available Applications</h6>
      <Row>
        {catalog.length === 0 ? (
          <div className="app-empty-card">No applications available in the catalog.</div>
        ) : catalog.map((app) => (
          <Col md={4} key={app._id} className="mb-3">
            <div className="app-card">
              <div className="d-flex align-items-center gap-2 mb-2">
                <FaStore className="text-muted" />
                <h6 className="fw-bold mb-0">{app.name}</h6>
              </div>
              <p className="text-muted small mb-2">{app.description}</p>
              <div className="d-flex justify-content-between align-items-center">
                <span className="small text-muted">{app.cost ? `$${app.cost}` : 'Free'}</span>
                <PermissionButton permKey="applications" method="post"
                  variant="primary"
                  size="sm"
                  disabled={isPurchased(app._id) || busyId === app._id}
                  onClick={() => handlePurchase(app)}
                >
                  {isPurchased(app._id) ? 'Installed' : 'Install'}
                </PermissionButton>
              </div>
            </div>
          </Col>
        ))}
      </Row>
    </div>
  );
};

function DeviceActionModal({ appId, action, onClose, onQueued }) {
  const installing = action === 'install';
  const [devices, setDevices] = useState(null);
  const [deviceId, setDeviceId] = useState('');
  const [interfaces, setInterfaces] = useState([]);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let active = true;
    api.get('/devices?response=detailed').then(({ data }) => {
      if (!Array.isArray(data)) throw new Error('Failed to load devices.');
      if (active) setDevices(data);
    }).catch(err => {
      if (active) setError(err.response?.data?.error || err.message || 'Failed to load devices.');
    });
    return () => { active = false; };
  }, []);

  const selected = devices?.find(device => device._id === deviceId);
  const installed = installing ? [] : devices?.flatMap(device => {
    const entry = device.applications?.find(item => String(item.app?._id || item.app) === String(appId));
    return entry ? [{ device, status: entry.status }] : [];
  });

  const submit = async device => {
    if (busy) return;
    if (!device) return setError('Select a device.');
    if (installing && !interfaces.length) return setError('Select at least one interface.');
    if (interfaces.length > 16) return setError('Select up to 16 interfaces.');
    if (!installing && !window.confirm(`Remove ntopng from ${device.name || device.machineId}?`)) return;

    const params = { deviceId: device._id };
    if (installing) params.interfaces = interfaces;
    setBusy(true);
    setError('');
    try {
      await api.post(`/appstore/purchased/${appId}/action`, { action, params });
      onQueued();
    } catch (err) {
      setError(err.response?.data?.error || err.message);
      setBusy(false);
    }
  };

  return (
    <Modal show size="lg" onHide={() => { if (!busy) onClose(); }} aria-labelledby="device-action-title">
      <Modal.Header closeButton={!busy}>
        <Modal.Title id="device-action-title">{installing ? 'Install on device' : 'Remove from device'}</Modal.Title>
      </Modal.Header>
      <Modal.Body>
        {error && <Alert variant="danger">{error}</Alert>}
        {!devices && !error && <p>Loading devices...</p>}
        {devices && installing && (
          <fieldset disabled={busy}>
            <Form.Group controlId="ntopng-device" className="mb-2">
              <Form.Label>Device</Form.Label>
              <Form.Select value={deviceId} onChange={event => {
                setDeviceId(event.target.value);
                setInterfaces([]);
                setError('');
              }}>
                <option value="">Select a device</option>
                {devices.map(device => (
                  <option key={device._id} value={device._id}>{device.name || device.machineId}</option>
                ))}
              </Form.Select>
            </Form.Group>
            {selected && <h6>Interfaces (select up to 16)</h6>}
            {selected && !selected.interfaces?.length && <p>No interfaces available.</p>}
            {selected?.interfaces?.map(iface => {
              const value = iface.devId || iface.name;
              return (
                <Form.Check key={iface._id || value} id={`iface-${iface._id || value}`}
                  label={iface.devId ? `${iface.name} (${iface.devId})` : iface.name}
                  checked={interfaces.includes(value)} onChange={event => {
                    setError('');
                    setInterfaces(event.target.checked ? [...interfaces, value] : interfaces.filter(id => id !== value));
                  }} />
              );
            })}
          </fieldset>
        )}
        {devices && !installing && (installed.length ? (
          <Table responsive size="sm">
            <thead><tr><th>Device name</th><th>Connected</th><th>Application status</th><th>Action</th></tr></thead>
            <tbody>
              {installed.map(({ device, status }) => (
                <tr key={device._id}>
                  <td>{device.name || device.machineId}</td>
                  <td>{device.isConnected ? 'Yes' : 'No'}</td>
                  <td>{status || '—'}</td>
                  <td><Button variant="outline-danger" size="sm" disabled={busy}
                    onClick={() => submit(device)}>Remove</Button></td>
                </tr>
              ))}
            </tbody>
          </Table>
        ) : <p>No devices have this application installed.</p>)}
      </Modal.Body>
      <Modal.Footer>
        <Button variant="secondary" disabled={busy} onClick={onClose}>Close</Button>
        {installing && devices && <Button disabled={busy} onClick={() => submit(selected)}>Install</Button>}
      </Modal.Footer>
    </Modal>
  );
}

function monitoringText(values) {
  if (!values || typeof values !== 'object' || Array.isArray(values)) return '—';
  return Object.entries(values)
    .filter(([, value]) => ['string', 'boolean', 'number'].includes(typeof value))
    .slice(0, 6)
    .map(([key, value]) => `${key}: ${value}`)
    .join(', ') || '—';
}

function DeviceStatus({ path }) {
  const [devices, setDevices] = useState(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let active = true;
    api.get(`${path}/status`).then(res => {
      if (active) setDevices(res.data?.devices || []);
    }).catch(() => {
      if (active) setFailed(true);
    });
    return () => { active = false; };
  }, [path]);

  if (failed) return <p className="text-muted">Device status unavailable</p>;
  if (!devices) return <p>Loading device status...</p>;
  if (!devices.length) return <p>No devices have this application installed.</p>;
  return (
    <Table responsive size="sm">
      <thead><tr><th>Device name</th><th>Connected</th><th>Application status</th><th>Monitoring</th></tr></thead>
      <tbody>
        {devices.map((device, index) => {
          const apps = device?.applications;
          const statuses = (Array.isArray(apps) ? apps : [apps])
            .map(entry => entry?.status).filter(Boolean);
          return (
            <tr key={device?.machineId || index}>
              <td>{device?.name || '—'}</td>
              <td>{device?.isConnected ? 'Yes' : 'No'}</td>
              <td>{statuses.join(', ') || '—'}</td>
              <td>{monitoringText(device?.monitoring)}</td>
            </tr>
          );
        })}
      </tbody>
    </Table>
  );
}

function NtopngModal({ app, onClose, onSaved }) {
  const { can } = useAuth();
  const editable = can('applications', 'put');
  const path = `/appstore/purchased/${app._id}`;
  const config = app.configuration || {};
  const [port, setPort] = useState(String(config.serverPort ?? ''));
  const [affinity, setAffinity] = useState(String(config.affinity ?? 0));
  const [password, setPassword] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [success, setSuccess] = useState('');

  const save = async () => {
    const body = { serverPort: Number(port), affinity: Number(affinity) };
    if (!Number.isInteger(body.serverPort) || body.serverPort < 1 || body.serverPort > 65535) {
      setError('Server port must be an integer from 1 to 65535.');
      return;
    }
    if (!affinity.trim() || !Number.isInteger(body.affinity) || body.affinity < 0) {
      setError('Affinity must be an integer greater than or equal to 0.');
      return;
    }
    if (password) body.adminPassword = password;
    const changed = body.serverPort !== config.serverPort || body.affinity !== config.affinity || password;
    setSaving(true);
    setError('');
    setSuccess('');
    try {
      const { data } = await api.put(path, body);
      if (data) onSaved(data);
      setPassword('');
      setSuccess(changed
        ? 'Configuration saved. flexiManage will send the updated configuration to devices with ntopng installed.'
        : 'Configuration saved.');
    } catch (err) {
      setError(err.response?.data?.error || err.message);
    } finally {
      setSaving(false);
    }
  };

  const name = app.appStoreApp?.name;
  return (
    <Modal show size="lg" onHide={onClose} aria-labelledby="ntopng-title">
      <Modal.Header closeButton>
        <Modal.Title id="ntopng-title">Configure ntopng{name && name !== 'ntopng' && ` (${name})`}</Modal.Title>
      </Modal.Header>
      <Modal.Body>
        <h6>Management-side configuration</h6>
        <div onChange={() => { setSuccess(''); setError(''); }}>
          <Form.Group controlId="ntopng-port" className="mb-2">
            <Form.Label>Server port</Form.Label>
            <Form.Control type="number" min={1} max={65535} disabled={!editable || saving}
              value={port} onChange={e => setPort(e.target.value)} />
          </Form.Group>
          <Form.Group controlId="ntopng-affinity" className="mb-2">
            <Form.Label>Affinity</Form.Label>
            <Form.Control type="number" min={0} disabled={!editable || saving}
              value={affinity} onChange={e => setAffinity(e.target.value)} />
          </Form.Group>
          <Form.Group controlId="ntopng-password">
            <Form.Label>Admin password</Form.Label>
            <Form.Control type="password" autoComplete="new-password" maxLength={128}
              disabled={!editable || saving} value={password} onChange={e => setPassword(e.target.value)} />
            <Form.Text>Leave blank to keep the current password.</Form.Text>
          </Form.Group>
        </div>
        <p>Admin password configured: {config.adminPasswordConfigured ? 'Yes' : 'No'}</p>
        {error && <Alert variant="danger">{error}</Alert>}
        {success && <Alert variant="success">{success}</Alert>}
        <h6>Device status (observed)</h6>
        <DeviceStatus path={path} />
      </Modal.Body>
      <Modal.Footer>
        <Button variant="secondary" onClick={onClose}>Close</Button>
        {editable && (
          <PermissionButton permKey="applications" method="put" variant="primary" disabled={saving} onClick={save}>
            Save
          </PermissionButton>
        )}
      </Modal.Footer>
    </Modal>
  );
}

export default AppStore;
