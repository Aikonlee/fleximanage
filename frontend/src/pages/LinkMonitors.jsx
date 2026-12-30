import PermissionButton from '../components/common/PermissionButton';
import React, { useCallback, useEffect, useState } from 'react';
import { Modal, Form, Button, Alert } from 'react-bootstrap';
import { FaPlus, FaEdit, FaTrash } from 'react-icons/fa';
import api from '../services/api';
import PageHeader from '../components/common/PageHeader';
import DataTable from '../components/common/DataTable';
import '../styles/unified-table.css';

const EMPTY_FORM = { name: '', type: 'icmp', servers: '', urls: '', timeout: 2000, threshold: 60, attempts: 3 };

const ProbeTable = ({ monitors, devices }) => {
  const byId = new Map(monitors.map((monitor) => [monitor._id, monitor]));
  const rows = [];
  let hasBindings = false;
  for (const device of devices) {
    for (const iface of device.interfaces || []) {
      const monitor = byId.get(iface.linkMonitor);
      if (!monitor) continue;
      hasBindings = true;
      const stats = device.deviceStatus?.wan_monitoring?.[iface.devId];
      if (!device.isConnected || !stats) continue;
      const label = iface.name || iface.devId;
      rows.push(
        <tr key={`${device._id}-${iface._id}`}>
          <td>{monitor.name}</td>
          <td>{device.name}</td>
          <td>{label}{stats.ifname && stats.ifname !== label && ` (${stats.ifname})`}</td>
          <td>{stats.connected == null ? '—' : stats.connected ? 'Yes' : 'No'}</td>
          <td>{Number.isFinite(stats.rtt) ? stats.rtt : '—'}</td>
          <td>{Number.isFinite(stats.drop_rate) ? stats.drop_rate : '—'}</td>
        </tr>
      );
    }
  }

  if (!rows.length) {
    return <p className="text-muted">{hasBindings ? 'No probe statistics reported yet.' : 'No interfaces are bound to a link monitor.'}</p>;
  }
  return (
    <div className="table-responsive">
      <table className="table table-sm" aria-label="Probe statistics">
        <thead>
          <tr><th>Monitor</th><th>Device</th><th>Interface</th><th>Connected</th><th>RTT (ms)</th><th>Drop Rate (%)</th></tr>
        </thead>
        <tbody>{rows}</tbody>
      </table>
    </div>
  );
};

const LinkMonitors = () => {
  const [monitors, setMonitors] = useState([]);
  const [devices, setDevices] = useState([]);
  const [deviceError, setDeviceError] = useState(false);
  const [refreshing, setRefreshing] = useState(true);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [showModal, setShowModal] = useState(false);
  const [editingId, setEditingId] = useState(null);
  const [form, setForm] = useState(EMPTY_FORM);
  const [saving, setSaving] = useState(false);

  const fetchMonitors = useCallback(async () => {
    try {
      const res = await api.get('/linkmonitors');
      setMonitors(res.data || []);
      setError(null);
    } catch (err) {
      setError(err.response?.data?.error || err.message || 'Failed to fetch link monitors');
    } finally {
      setLoading(false);
    }
  }, []);

  const refresh = useCallback(async () => {
    setRefreshing(true);
    const monitorsRequest = fetchMonitors();
    try {
      const { data } = await api.get('/devices?response=detailed');
      setDevices(Array.isArray(data) ? data : data.devices || data.items || []);
      setDeviceError(false);
    } catch {
      setDeviceError(true);
    }
    await monitorsRequest;
    setRefreshing(false);
  }, [fetchMonitors]);

  useEffect(() => { refresh(); }, [refresh]);

  const openCreate = () => {
    setEditingId(null);
    setForm(EMPTY_FORM);
    setShowModal(true);
  };
  const openEdit = (monitor) => {
    setEditingId(monitor._id);
    setForm({
      name: monitor.name || '',
      type: monitor.type || 'icmp',
      servers: (monitor.servers || []).join(', '),
      urls: (monitor.urls || []).join(', '),
      timeout: monitor.timeout ?? 2000,
      threshold: monitor.threshold ?? 60,
      attempts: monitor.attempts ?? 3,
    });
    setShowModal(true);
  };

  const handleSave = async () => {
    setSaving(true);
    try {
      const payload = {
        name: form.name,
        type: form.type,
        servers: form.servers.split(',').map((s) => s.trim()).filter(Boolean),
        urls: form.urls.split(',').map((s) => s.trim()).filter(Boolean),
        timeout: Number(form.timeout),
        threshold: Number(form.threshold),
        attempts: Number(form.attempts),
      };
      if (editingId) await api.put(`/linkmonitors/${editingId}`, payload);
      else await api.post('/linkmonitors', payload);
      setShowModal(false);
      await fetchMonitors();
    } catch (err) {
      setError(err.response?.data?.error || err.message || 'Failed to save link monitor');
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (monitor) => {
    if (!window.confirm(`Delete link monitor "${monitor.name}"?`)) return;
    try {
      await api.delete(`/linkmonitors/${monitor._id}`);
      await fetchMonitors();
    } catch (err) {
      setError(err.response?.data?.error || err.message || 'Failed to delete link monitor');
    }
  };

  const columns = [
    { key: 'name', label: 'Name', sortable: true },
    { key: 'type', label: 'Type', render: (row) => row.type.toUpperCase() },
    { key: 'targets', label: 'Targets', render: (row) => (row.type === 'icmp' ? (row.servers || []).join(', ') : (row.urls || []).join(', ')) || '-' },
    { key: 'threshold', label: 'Threshold %' },
    { key: 'timeout', label: 'Timeout (ms)' },
    {
      key: 'actions',
      label: 'Actions',
      render: (row) => (
        <div className="action-buttons">
          <PermissionButton permKey="linkmonitors" method={'put'} variant="link" size="sm" onClick={() => openEdit(row)} title="Edit"><FaEdit /></PermissionButton>
          <PermissionButton permKey="linkmonitors" method={'delete'} variant="link" size="sm" className="text-danger" onClick={() => handleDelete(row)} title="Delete"><FaTrash /></PermissionButton>
        </div>
      ),
    },
  ];

  return (
    <div className="page-container">
      <PageHeader
        breadcrumb={[{ label: 'Home', path: '/home' }, { label: 'Traffic Optimization' }, { label: 'Link Monitors' }]}
        title="Link Monitors"
      />
      <p className="text-muted small mb-2">
        Link monitors are pushed to flexiEdge devices (agent 6.4 and newer) and bound to individual WAN
        interfaces from the device’s interface settings. Probe statistics below come from the device status
        cache and appear for connected devices that have reported them.
      </p>
      {error && <Alert variant="danger" onClose={() => setError(null)} dismissible>{error}</Alert>}
      {loading ? (
        <p className="text-muted">Loading...</p>
      ) : (
        <DataTable
          columns={columns}
          rows={monitors}
          actions={<PermissionButton permKey="linkmonitors" method={'post'} variant="primary" onClick={openCreate}><FaPlus className="me-2" /> New Link Monitor</PermissionButton>}
          emptyMessage="No link monitors configured yet."
        />
      )}

      <section className="mt-4">
        <div className="d-flex align-items-center justify-content-between mb-2">
          <h2 className="h5 mb-0">Probe statistics</h2>
          <Button variant="outline-primary" size="sm" onClick={refresh} disabled={refreshing}>Refresh</Button>
        </div>
        {refreshing ? (
          <p className="text-muted">Loading...</p>
        ) : deviceError ? (
          <p className="text-muted small">Unable to load device probe statistics</p>
        ) : (
          <ProbeTable monitors={monitors} devices={devices} />
        )}
      </section>

      <Modal show={showModal} onHide={() => setShowModal(false)} centered>
        <Modal.Header closeButton><Modal.Title>{editingId ? 'Edit Link Monitor' : 'New Link Monitor'}</Modal.Title></Modal.Header>
        <Modal.Body>
          <Form>
            <Form.Group className="mb-3"><Form.Label>Name</Form.Label><Form.Control value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} /></Form.Group>
            <Form.Group className="mb-3">
              <Form.Label>Type</Form.Label>
              <Form.Select value={form.type} onChange={(e) => setForm({ ...form, type: e.target.value })}>
                <option value="icmp">ICMP</option>
                <option value="http">HTTP</option>
              </Form.Select>
            </Form.Group>
            {form.type === 'icmp' ? (
              <Form.Group className="mb-3"><Form.Label>Server IPs (comma separated)</Form.Label><Form.Control value={form.servers} onChange={(e) => setForm({ ...form, servers: e.target.value })} placeholder="8.8.8.8, 1.1.1.1" /></Form.Group>
            ) : (
              <Form.Group className="mb-3"><Form.Label>URLs (comma separated)</Form.Label><Form.Control value={form.urls} onChange={(e) => setForm({ ...form, urls: e.target.value })} placeholder="https://example.com" /></Form.Group>
            )}
            <Form.Group className="mb-3"><Form.Label>Timeout (ms)</Form.Label><Form.Control type="number" value={form.timeout} onChange={(e) => setForm({ ...form, timeout: e.target.value })} /></Form.Group>
            <Form.Group className="mb-3"><Form.Label>Threshold (acceptable success rate %)</Form.Label><Form.Control type="number" min={0} max={100} value={form.threshold} onChange={(e) => setForm({ ...form, threshold: e.target.value })} /></Form.Group>
            <Form.Group className="mb-3"><Form.Label>Attempts</Form.Label><Form.Control type="number" min={1} value={form.attempts} onChange={(e) => setForm({ ...form, attempts: e.target.value })} /></Form.Group>
          </Form>
        </Modal.Body>
        <Modal.Footer>
          <Button variant="secondary" onClick={() => setShowModal(false)}>Cancel</Button>
          <PermissionButton permKey="linkmonitors" method={editingId ? 'put' : 'post'} variant="primary" onClick={handleSave} disabled={saving || !form.name}>{saving ? 'Saving...' : 'Save'}</PermissionButton>
        </Modal.Footer>
      </Modal>
    </div>
  );
};

export default LinkMonitors;
