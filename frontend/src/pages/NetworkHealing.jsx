import React, { useEffect, useState } from 'react';
import { Alert, Badge, Button, Card, Table } from 'react-bootstrap';
import { Link } from 'react-router-dom';
import PageHeader from '../components/common/PageHeader';
import api from '../services/api';

function endpoint(device, names) {
  const id = typeof device === 'object' ? device?._id ?? device?.id : device;
  return names.get(id) || device?.name || device?.hostname || id || '-';
}

function summarize(tunnels, devices) {
  const names = new Map(devices.map(device => [device._id ?? device.id, device.name || device.hostname]));
  const attention = [];
  let connected = 0;
  let pending = 0;
  for (const tunnel of tunnels) {
    const status = tunnel.tunnelStatus || (tunnel.isActive ? 'Connected' : 'Inactive');
    const isPending = status === 'Pending' || tunnel.isPending === true;
    if (status === 'Connected') connected++;
    if (isPending) pending++;
    if (isPending || status !== 'Connected') {
      attention.push({ tunnel, status, isPending });
    }
  }
  return { names, attention, counts: {
    Total: tunnels.length, Connected: connected, Pending: pending, 'Not connected': tunnels.length - connected
  } };
}

export default function NetworkHealing() {
  const [refresh, setRefresh] = useState(0);
  const [report, setReport] = useState(null);
  const [error, setError] = useState(false);
  const loading = !report && !error;

  function reload() {
    setReport(null);
    setError(false);
    setRefresh(value => value + 1);
  }

  useEffect(() => {
    let current = true;
    Promise.all([api.get('/tunnels'), api.get('/devices?response=detailed')])
      .then(([tunnels, devices]) => {
        if (current) setReport(summarize(tunnels.data, devices.data));
      })
      .catch(() => {
        if (current) setError(true);
      });
    return () => { current = false; };
  }, [refresh]);

  return (
    <div className="container-fluid">
      <PageHeader title="Network Healing"
        breadcrumb={[{ label: 'Home', path: '/home' }, { label: 'Security' }, { label: 'Network Healing' }]}
        actions={<Button size="sm" onClick={reload} disabled={loading}>Refresh</Button>} />
      <Alert variant="info">
        <p className="mb-2">Tunnel self-healing is automatic. This page reports observed pending/self-healing tunnels; it does not configure an AI model or healing policy.</p>
        <Link to="/tunnels" className="me-3">Open Tunnels</Link>
        <Link to="/devices">Open Devices</Link>
      </Alert>
      {loading && <p role="status">Loading tunnels…</p>}
      {error && <Alert variant="danger">
        Unable to load network healing status.{' '}
        <Button variant="outline-danger" size="sm" onClick={reload}>Retry</Button>
      </Alert>}
      {report && <>
        <div className="row g-3 mb-4">
          {Object.entries(report.counts).map(([label, count]) => (
            <div className="col-6 col-md-3" key={label}>
              <Card body>
                <div className="text-muted">{label}</div>
                <strong className="fs-4">{count}</strong>
              </Card>
            </div>
          ))}
        </div>
        <h2 className="h5">Tunnels needing attention</h2>
        {report.attention.length === 0 ? <p>No tunnels currently need attention.</p> : (
          <Table responsive hover>
            <thead>
              <tr><th>Tunnel</th><th>Endpoint A</th><th>Endpoint B</th><th>Status</th><th>Pending reason</th></tr>
            </thead>
            <tbody>
              {report.attention.map(({ tunnel, status, isPending }) => (
                <tr key={tunnel._id ?? tunnel.id ?? tunnel.num ?? tunnel.name}>
                  <td><Link to="/tunnels">{tunnel.name || (tunnel.num != null ? `#${tunnel.num}` : 'View tunnel')}</Link></td>
                  <td>{endpoint(tunnel.deviceA, report.names)}</td>
                  <td>{endpoint(tunnel.peer || tunnel.deviceB, report.names)}</td>
                  <td>
                    <Badge bg={status === 'Connected' ? 'success' : status === 'Pending' ? 'warning' : 'secondary'}
                      text={status === 'Pending' ? 'dark' : undefined}>{status}</Badge>{' '}
                    {isPending && status !== 'Pending' && <Badge bg="warning" text="dark">Pending</Badge>}
                  </td>
                  <td>{tunnel.pendingReason || 'No reason reported'}</td>
                </tr>
              ))}
            </tbody>
          </Table>
        )}
      </>}
    </div>
  );
}
