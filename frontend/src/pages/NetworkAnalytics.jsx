import React, { useEffect, useRef, useState } from 'react';
import { Alert, Button, Card, Form, Table } from 'react-bootstrap';
import { ResponsiveContainer, ComposedChart, Line, XAxis, YAxis, Tooltip, Legend } from 'recharts';
import api from '../services/api';
import { useAuth } from '../auth/AuthContext';
import { getSeries, probeNetworkAnalytics } from '../api/networkAnalytics';
import PageHeader from '../components/common/PageHeader';

const day = 86400;
const windows = {
  '24h': { interval: 300, span: day },
  '7d': { interval: 3600, span: 7 * day },
  '30d': { interval: 3600, span: 30 * day }
};
const traffic = ['rx_bps', 'tx_bps', 'rx_pps', 'tx_pps'];
const metrics = {
  org: traffic, device: traffic, interface: traffic,
  tunnel: [...traffic, 'rtt', 'drop_rate'],
  health: ['cpu', 'mem', 'disk', 'temp'], application: ['reported']
};
const selectors = {
  interface: ['interface', 'Interface key'],
  tunnel: ['tunnel', 'Tunnel key'],
  application: ['app', 'Application']
};
const objectId = /^[a-f0-9]{24}$/i;
const formatTime = start => new Date(start * 1000).toLocaleString([], { timeZone: 'UTC' });

const deviceList = (response) => {
  const data = response?.data;
  if (Array.isArray(data)) return data;
  if (Array.isArray(data?.devices)) return data.devices;
  if (Array.isArray(data?.items)) return data.items;
  return [];
};

function Results({ points, query }) {
  if (!points.length) return <Alert variant="secondary">No analytics data for this range yet.</Alert>;
  return <>
    <ResponsiveContainer width="100%" height={380}>
      <ComposedChart data={points}>
        <XAxis dataKey="start" type="number" domain={[query.from, query.to]} tickFormatter={formatTime} />
        <YAxis label={{ value: query.metric, angle: -90, position: 'insideLeft' }} />
        <Tooltip labelFormatter={formatTime} />
        <Legend />
        <Line dataKey="min" stroke="#198754" strokeOpacity={0.45} dot={false} />
        <Line dataKey="max" stroke="#dc3545" strokeOpacity={0.45} dot={false} />
        <Line dataKey="mean" stroke="#0d6efd" strokeWidth={2} dot={points.length === 1} />
      </ComposedChart>
    </ResponsiveContainer>
    <Table responsive striped size="sm">
      <thead><tr><th>Start (UTC)</th><th>Mean</th><th>Min</th><th>Max</th><th>Count</th></tr></thead>
      <tbody>{points.map(p => <tr key={p.start}>
        <td>{new Date(p.start * 1000).toISOString()}</td>
        <td>{p.mean}</td><td>{p.min}</td><td>{p.max}</td><td>{p.count}</td>
      </tr>)}</tbody>
    </Table>
  </>;
}

function seriesError({ status, data } = {}) {
  if (status === 400) return [data?.code || 'BAD_REQUEST', data?.field].filter(Boolean).join(' – ');
  if (status === 503) return 'Analytics service unavailable';
  if (status === 403) return 'You do not have permission to view network analytics.';
  if (status === 401) return 'Sign in to view network analytics.';
  return 'Unable to load network analytics.';
}

function Dashboard({ org }) {
  const [available, setAvailable] = useState(null);
  const [devices, setDevices] = useState([]);
  const [deviceError, setDeviceError] = useState(false);
  const [range, setRange] = useState('24h');
  const [scope, setScope] = useState('org');
  const [metric, setMetric] = useState('rx_bps');
  const [device, setDevice] = useState('');
  const [key, setKey] = useState('');
  const [result, setResult] = useState(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const request = useRef(0);
  const needsDevice = scope !== 'org';
  const [selector, label] = selectors[scope] || [];

  useEffect(() => {
    let active = true;
    probeNetworkAnalytics(org).then(ok => {
      if (active) setAvailable(ok);
    });
    return () => { active = false; request.current = null; };
  }, [org]);

  useEffect(() => {
    if (!available || !needsDevice) return;
    let active = true;
    setDeviceError(false);
    api.get('/devices?response=detailed').then(response => {
      if (active) setDevices(deviceList(response));
    }).catch(() => {
      if (active) setDeviceError(true);
    });
    return () => { active = false; };
  }, [available, needsDevice]);

  if (available === null) return null;
  if (!available) return <Alert variant="info">Network analytics is not enabled.</Alert>;

  let validation = '';
  if (!objectId.test(org)) validation = 'Invalid organization ID.';
  else if (needsDevice && !objectId.test(device)) validation = 'Select a device.';
  else if (selector && !key.trim()) validation = label + ' is required.';
  else if (selector && key.length > 128) validation = label + ' must be at most 128 characters.';

  function reset() {
    request.current++;
    setLoading(false);
    setResult(null);
    setError('');
  }

  async function load(more = false) {
    if (validation) return;
    const now = Date.now() / 1000;
    const { interval, span } = windows[range];
    const to = Math.floor(now / interval) * interval;
    const query = more ? result.query : {
      org, scope, metric, from: to - span, to, interval,
      ...(needsDevice && { device }), ...(selector && { [selector]: key })
    };
    const retention = interval === 300 ? 8 : 35;
    if (query.from < 0 || query.to > now || query.from + interval + retention * day <= now) {
      setError('Choose a range within the past ' + retention + ' days and load again.');
      return;
    }
    const id = ++request.current;
    setLoading(true);
    setError('');
    if (!more) setResult(null);
    try {
      const { data } = await getSeries(more ? { ...query, cursor: result.nextCursor } : query);
      if (id !== request.current) return;
      setResult({ query, points: more ? [...result.points, ...data.points] : data.points,
        nextCursor: data.nextCursor });
    } catch (err) {
      if (id !== request.current) return;
      if (err.response?.status === 404) setAvailable(false);
      else setError(seriesError(err.response));
    } finally {
      if (id === request.current) setLoading(false);
    }
  }

  function select(name, value, choices, change) {
    return <Form.Group controlId={'analytics-' + name}>
      <Form.Label>{name}</Form.Label>
      <Form.Select value={value} onChange={e => { reset(); change(e.target.value); }}>
        {choices.map(choice => <option key={choice}>{choice}</option>)}
      </Form.Select>
    </Form.Group>;
  }

  return <>
    <Card className="mb-3"><Card.Body>
      <Form noValidate onSubmit={e => { e.preventDefault(); load(); }}>
        <div className="d-flex flex-wrap gap-3 align-items-end">
          {select('Window', range, Object.keys(windows), setRange)}
          {select('Scope', scope, Object.keys(metrics), value => {
            setScope(value);
            setMetric(metrics[value][0]);
            setKey('');
          })}
          {select('Metric', metric, metrics[scope], setMetric)}
          {needsDevice && <Form.Group controlId="analytics-device">
            <Form.Label>Device</Form.Label>
            <Form.Select required value={device} onChange={e => { reset(); setDevice(e.target.value); }}>
              <option value="">Select device</option>
              {devices.map(d => {
                const id = d._id || d.id;
                return <option key={id} value={id}>{d.name || id}</option>;
              })}
            </Form.Select>
          </Form.Group>}
          {selector && <Form.Group controlId="analytics-key">
            <Form.Label>{label}</Form.Label>
            <Form.Control required value={key} onChange={e => { reset(); setKey(e.target.value); }} />
          </Form.Group>}
          <Button type="submit" disabled={loading || !!validation}>Load</Button>
        </div>
        {scope === 'interface' && <Form.Text>Stored interface keys use colons, e.g. pci:0000:02:00.00.</Form.Text>}
        {needsDevice && deviceError && <Alert variant="danger">Unable to load devices.</Alert>}
        {validation && <div className="mt-2" role="status">{validation}</div>}
      </Form>
    </Card.Body></Card>
    {error && <Alert variant="danger">{error}</Alert>}
    {result && <Results {...result} />}
    {result?.nextCursor != null && <Button disabled={loading} onClick={() => load(true)}>Load more</Button>}
  </>;
}

export default function NetworkAnalytics() {
  const { orgId } = useAuth();
  return <>
    <PageHeader title="Network Analytics" breadcrumb={[
      { label: 'Home', path: '/home' }, { label: 'Dashboards' }, { label: 'Network Analytics' }
    ]} />
    <p>Reads persisted 5-minute (300s) or hourly (3600s) rollups. Results may be live or recomputed. Times are UTC.</p>
    <Dashboard key={orgId} org={orgId} />
  </>;
}
