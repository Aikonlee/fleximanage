import React, { useEffect, useState } from 'react';
import { Alert, Button, Card, Form, Table } from 'react-bootstrap';
import api from '../services/api';
import { useAuth } from '../auth/AuthContext';
import PageHeader from '../components/common/PageHeader';
import {
  createVrf, deleteVrf, getDeviceStatus, getVrf,
  listVrfs, probeVrfs, updateVrf
} from '../api/vrfs';

const idOf = value => value?._id || value?.id || value;
const message = error => {
  const data = error.response?.data;
  return [data?.code || data?.errorCode || error.message, data?.field].filter(Boolean).join(' · ');
};

function DeviceSelect({ devices, value, onChange, disabled, label }) {
  return <Form.Label>{label}
    <Form.Select value={value} disabled={disabled} onChange={e => onChange(e.target.value)}>
      <option value="">Select a device</option>
      {devices.map(d => <option key={idOf(d)} value={idOf(d)}>{d.name || idOf(d)}</option>)}
    </Form.Select>
  </Form.Label>;
}

function ipv4(value) {
  const parts = value.split('.');
  return parts.length === 4 && parts.every(n => /^(0|[1-9]\d{0,2})$/.test(n) && Number(n) <= 255);
}

function validateRoutes(routes, bindings) {
  const destinations = new Set();
  for (const route of routes) {
    const { destination, gateway, metric } = route;
    const [ip, prefix, extra] = destination.split('/');
    if (!ipv4(ip) || extra !== undefined || !/^[1-9]\d?$/.test(prefix) || Number(prefix) > 32) {
      return 'Enter an IPv4 destination CIDR with prefix 1–32.';
    }
    if (destinations.has(destination)) return 'Duplicate route destination.';
    destinations.add(destination);
    if (!ipv4(gateway) || gateway === '0.0.0.0') return 'Enter a nonzero IPv4 gateway.';
    if (!bindings.includes(route.interface)) return 'Choose a bound interface for each route.';
    if (metric === '' || !Number.isInteger(+metric) || +metric < 0 || +metric > 65535) {
      return 'Metric must be an integer from 0 to 65535.';
    }
  }
}

const keyOf = iface => iface.devId.replace(/\./g, ':');
const bindingsOf = row => [...(row.interfaces || []), ...(row.subInterfaces || [])];

function Editor({ devices, vrf, save, cancel }) {
  const [device, setDevice] = useState(idOf(vrf.device) || '');
  const [interfaces, setInterfaces] = useState(vrf.interfaces || []);
  const [subInterfaces, setSubInterfaces] = useState(vrf.subInterfaces || []);
  const [routes, setRoutes] = useState(vrf.routes || []);
  const [error, setError] = useState('');
  const inventory = devices.find(d => idOf(d) === device)?.interfaces || [];
  const parents = inventory.filter(i => i.devId && !i.parentDevId && ['LAN', 'TRUNK'].includes(i.type));
  const children = inventory.filter(i => i.devId && i.isAssigned && i.parentDevId &&
    i.vlanTag != null && i.vlanTag !== '' && parents.some(p => p.devId === i.parentDevId));
  const bindings = [...interfaces, ...subInterfaces];

  function choices(label, options, selected, change) {
    return <fieldset className="mb-2"><legend className="fs-6">{label}</legend>
      {options.map(keyOf).map(key => <Form.Check key={key} id={label + '-' + key} label={key}
        value={key} checked={selected.includes(key)} onChange={e =>
          change(e.target.checked ? [...selected, key] : selected.filter(k => k !== key))} />)}
    </fieldset>;
  }

  function submit(event) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const name = fields.get('name');
    const vrfId = Number(vrf.vrfId ?? fields.get('vrfId'));
    if (!device) return setError('Select a device.');
    if (!/^[a-z][a-z0-9_-]{0,31}$/.test(name)) {
      return setError('Start the name with a lowercase letter. Use up to 32 lowercase letters, digits, underscores or hyphens.');
    }
    if (['global', 'default'].includes(name)) return setError('This name is reserved.');
    if (!Number.isInteger(vrfId) || vrfId < 1000 || vrfId > 65535) return setError('VRF ID must be an integer from 1000 to 65535.');
    const invalid = validateRoutes(routes, bindings);
    if (invalid) return setError(invalid);
    // Leak exports and reserved tunnel/policy bindings are edited in a later package.
    save({ device, name, description: fields.get('description'), vrfId, interfaces, subInterfaces,
      routes: routes.map(r => ({ ...r, metric: Number(r.metric) })),
      exports: vrf._id ? (vrf.exports || []) : [],
      ...(vrf._id && { revision: vrf.revision }) });
  }

  return <Card className="mb-3"><Card.Body><Form noValidate onSubmit={submit}>
    <div className="d-flex gap-3 flex-wrap">
      <DeviceSelect label="Device" devices={devices} value={device} disabled={!!vrf._id}
        onChange={id => { setDevice(id); setInterfaces([]); setSubInterfaces([]); setRoutes([]); }} />
      <Form.Label>Name<Form.Control name="name" defaultValue={vrf.name} /></Form.Label>
      <Form.Label>Description<Form.Control name="description" defaultValue={vrf.description} /></Form.Label>
      <Form.Label>VRF ID<Form.Control name="vrfId" type="number" disabled={!!vrf._id} defaultValue={vrf.vrfId} /></Form.Label>
    </div>
    {choices('Interfaces', parents.filter(i => i.isAssigned), interfaces, setInterfaces)}
    {choices('Subinterfaces', children, subInterfaces, setSubInterfaces)}
    <h5>Routes</h5>
    {routes.map((route, index) => {
      const update = field => e => setRoutes(routes.map((r, i) => i === index ? { ...r, [field]: e.target.value } : r));
      return <div key={index} className="d-flex gap-2 flex-wrap align-items-center">
        {['destination', 'gateway', 'metric'].map(field => <Form.Label key={field}>
          {{ destination: 'Destination CIDR', gateway: 'Gateway', metric: 'Metric' }[field]}
          <Form.Control type={field === 'metric' ? 'number' : 'text'} value={route[field]} onChange={update(field)} />
        </Form.Label>)}
        <Form.Label>Route interface<Form.Select value={route.interface} onChange={update('interface')}>
          <option value="">Select an interface</option>
          {bindings.map(key => <option key={key}>{key}</option>)}
        </Form.Select></Form.Label>
        <Button variant="outline-danger" onClick={() => setRoutes(routes.filter((_, i) => i !== index))}>Remove route</Button>
      </div>;
    })}
    <Button variant="outline-primary" className="mb-3" onClick={() => setRoutes([...routes,
      { destination: '', gateway: '', interface: '', metric: 0 }])}>Add route</Button>
    {error && <Alert variant="danger">{error}</Alert>}
    <div><Button type="submit">Save</Button> <Button variant="secondary" onClick={cancel}>Cancel</Button></div>
  </Form></Card.Body></Card>;
}

export function VrfStatus({ status }) {
  const { observed } = status;
  return <>
    <div>Saved: {status.saved.map(s => s.vrfId + ' (revision ' + s.revision + ')').join(', ') || 'none'}</div>
    <div>Observed: {observed == null ? 'not observed yet' :
      <>Generation: {observed.generation} · Tables: {JSON.stringify(observed.tables)} · Checked at: {observed.checkedAt}</>}</div>
    <div>State: {status.state} · Generation: {status.generation} {status.errorCode}</div>
  </>;
}

function DeviceStatus({ devices, version }) {
  const [device, setDevice] = useState('');
  const [status, setStatus] = useState(null);
  const [error, setError] = useState('');
  useEffect(() => {
    let active = true;
    setStatus(null);
    setError('');
    if (device) getDeviceStatus(device).then(({ data }) => {
      if (active) setStatus(data);
    }).catch(err => { if (active) setError(message(err)); });
    return () => { active = false; };
  }, [device, version]);

  return <Card><Card.Body>
    <Card.Title>Device status</Card.Title>
    <DeviceSelect label="Status device" devices={devices} value={device} onChange={setDevice} />
    {error && <Alert variant="danger">{error}</Alert>}
    {status && <VrfStatus status={status} />}
  </Card.Body></Card>;
}

export default function Vrfs() {
  const { orgId, can } = useAuth();
  return <VrfPage key={orgId} can={can} />;
}

function VrfPage({ can }) {
  const [available, setAvailable] = useState(null);
  const [devices, setDevices] = useState([]);
  const [deviceError, setDeviceError] = useState('');
  const [page, setPage] = useState(null);
  const [cursor, setCursor] = useState(undefined);
  const [version, setVersion] = useState(0);
  const [editing, setEditing] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const mayEdit = can('vrfs', 'put');
  const mayDelete = can('vrfs', 'delete');
  const mayCreate = can('vrfs', 'post');

  useEffect(() => {
    let active = true;
    probeVrfs().then(ok => {
      if (!active) return;
      setAvailable(ok);
      if (!ok) return;
      api.get('/devices?response=detailed').then(({ data }) => {
        if (active) setDevices(Array.isArray(data) ? data : data.devices || data.items || []);
      }).catch(err => { if (active) setDeviceError(message(err)); });
    });
    return () => { active = false; };
  }, []);

  useEffect(() => {
    if (!available) return;
    let active = true;
    async function load() {
      setPage(null);
      setError('');
      let data;
      try {
        ({ data } = await listVrfs({ limit: 10, cursor }));
        if (!active) return;
        const items = await Promise.all(data.items.map(async row =>
          (await getVrf(row._id)).data));
        if (active) setPage({ items, nextCursor: data.nextCursor });
      } catch (err) {
        if (!active) return;
        if (!data && err.response?.status === 404) setAvailable(false);
        else setError(message(err));
      }
    }
    load();
    return () => { active = false; };
  }, [available, cursor, version]);

  function refresh() {
    setCursor(undefined);
    setVersion(v => v + 1);
  }

  async function mutate(request) {
    setBusy(true);
    setNotice('');
    try {
      await request();
    } catch (err) {
      setNotice(message(err));
      if (![409, 404].includes(err.response?.status)) return;
    } finally {
      setBusy(false);
    }
    setEditing(null);
    refresh();
  }

  if (available === false) return <Alert variant="info">VRF segmentation is not enabled.</Alert>;
  return <>
    <PageHeader title="VRF Segmentation" breadcrumb={[{ label: 'Home', path: '/home' },
      { label: 'Traffic Optimization' }, { label: 'VRF Segmentation' }]} actions={null} />
    {deviceError && <Alert variant="danger">Unable to load devices. {deviceError}</Alert>}
    {notice && <Alert variant="warning">{notice}</Alert>}
    {error && <Alert variant="danger">{error} <Button onClick={refresh}>Retry</Button></Alert>}
    {!page && !error && <p>Loading VRFs…</p>}
    {page && <fieldset disabled={busy}>
      {editing && (editing._id ? mayEdit : mayCreate) && <Editor devices={devices} vrf={editing}
        cancel={() => setEditing(null)} save={body => mutate(() => editing._id
          ? updateVrf(editing._id, body) : createVrf(body))} />}
      <Card className="mb-3"><Card.Body>
        {mayCreate && !editing && <Button onClick={() => setEditing({})}>Create</Button>}
        <Table responsive hover>
          <thead><tr>{['Name', 'Device', 'VRF ID', 'Bindings', 'Routes', 'Description', 'Revision'].map(h => <th key={h}>{h}</th>)}
            {(mayEdit || mayDelete) && <th>Actions</th>}</tr></thead>
          <tbody>{page.items.map(row => {
            const { _id, revision } = row;
            return <tr key={_id}>
              <td>{row.name}</td>
              <td>{devices.find(d => idOf(d) === idOf(row.device))?.name || idOf(row.device)}</td>
              <td>{row.vrfId}</td><td>{bindingsOf(row).join(', ')}</td>
              <td>{row.routes?.map(r => r.destination).join(', ')}</td><td>{row.description}</td>
              <td>{revision}</td>
              {(mayEdit || mayDelete) && <td>
                {mayEdit && <Button disabled={!!editing} variant="link" onClick={() => setEditing(row)}>Edit</Button>}
                {mayDelete && <Button disabled={!!editing} variant="outline-danger" onClick={() => {
                  if (window.confirm('Delete VRF ' + row.name + '?')) mutate(() => deleteVrf(_id, revision));
                }}>Delete</Button>}
              </td>}
            </tr>;
          })}</tbody>
        </Table>
        {!page.items.length && <p>No VRFs found.</p>}
        {cursor && <Button disabled={!!editing} onClick={refresh}>First page</Button>}
        {page.nextCursor && <Button disabled={!!editing} onClick={() => setCursor(page.nextCursor)}>Next page</Button>}
      </Card.Body></Card>
    </fieldset>}
    {available && (page || version > 0) && <DeviceStatus devices={devices} version={version} />}
  </>;
}
