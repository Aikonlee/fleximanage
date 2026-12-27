import React, { useEffect, useState } from 'react';
import { Alert, Button, Card, Form, Table } from 'react-bootstrap';
import api from '../services/api';
import { useAuth } from '../auth/AuthContext';
import PageHeader from '../components/common/PageHeader';
import {
  createDiversion, deleteDiversion, getDeviceStatus, getDiversion,
  listDiversions, probeAppDiversions, updateDiversion
} from '../api/appDiversions';

const idOf = value => value?._id || value?.id || value;
const message = error => {
  const data = error.response?.data;
  return [data?.code || data?.errorCode || error.message, data?.field].filter(Boolean).join(' · ');
};

function validCidr(value) {
  if (!value) return true;
  const parts = value.match(/^(\d{1,3}(?:\.\d{1,3}){3})\/(\d{1,2})$/);
  return parts && Number(parts[2]) <= 32 && parts[1].split('.').every(n => Number(n) <= 255);
}

function DeviceSelect({ devices, value, onChange, disabled, label }) {
  return <Form.Label>{label}
    <Form.Select value={value} disabled={disabled} onChange={e => onChange(e.target.value)}>
      <option value="">Select a device</option>
      {devices.map(d => <option key={idOf(d)} value={idOf(d)}>{d.name || idOf(d)}</option>)}
    </Form.Select>
  </Form.Label>;
}

function Editor({ devices, policy, save, cancel }) {
  const { subject, match, egress } = policy;
  const [device, setDevice] = useState(policy.device || '');
  const [kind, setKind] = useState(egress?.kind || 'underlay');
  const [error, setError] = useState('');
  const inventory = devices.find(d => idOf(d) === device);
  const apps = (inventory?.applications || []).filter(a => a.status === 'installed' && !a.pendingToUpgrade);
  const appKey = a => idOf(a.app) + '/' + a.identifier;

  function submit(event) {
    event.preventDefault();
    const fields = Object.fromEntries(new FormData(event.currentTarget));
    const app = apps.find(a => appKey(a) === fields.application);
    if (!app) return setError('Select an installed application.');
    const { name, source, destination, protocol, tunnel, side, devId } = fields;
    if (!/^[a-z][a-z0-9_-]{0,31}$/.test(name)) {
      return setError('Start the name with a lowercase letter. Use up to 32 lowercase letters, digits, underscores or hyphens.');
    }
    if (![source, destination].every(validCidr)) return setError('Enter a valid IPv4 CIDR, such as 192.0.2.0/24.');
    const from = Number(fields.from);
    const to = Number(fields.to);
    if (![from, to].every(Number.isInteger) || from < 1 || to > 65535 || from > to) {
      return setError('Use ports from 1 to 65535 in ascending order.');
    }
    const target = { kind };
    if (kind === 'interface') Object.assign(target, { devId, key: devId.replace(/\./g, ':') });
    if (kind === 'tunnel') Object.assign(target, { tunnel, side });
    save({
      name, device, enabled: Boolean(fields.enabled),
      subject: { kind: 'app', application: idOf(app.app), identifier: app.identifier },
      match: {
        ...(source && { source }), ...(destination && { destination }),
        ...(match?.interfaceMark != null && { interfaceMark: match.interfaceMark }),
        protocol, ports: { from, to }
      },
      egress: target,
      ...(policy.revision && { revision: policy.revision })
    });
  }

  return <Card className="mb-3"><Card.Body>
    <Form onSubmit={submit}>
      <Card.Title>{subject ? 'Edit policy' : 'Create policy'}</Card.Title>
      {error && <Alert variant="danger">{error}</Alert>}
      <div className="d-flex flex-wrap gap-3">
        <DeviceSelect label="Device" devices={devices} value={device} disabled={!!subject}
          onChange={id => { setDevice(id); setError(''); }} />
        <Form.Label>Application
          <Form.Select key={device} name="application" required disabled={!!subject}
            defaultValue={subject ? subject.application + '/' + subject.identifier : ''}>
            <option value="">Select an installed application</option>
            {apps.map(a => <option key={appKey(a)} value={appKey(a)}>{a.identifier}</option>)}
          </Form.Select>
        </Form.Label>
        {subject && <input type="hidden" name="application" value={subject.application + '/' + subject.identifier} />}
        <Form.Label>Name<Form.Control name="name" required defaultValue={policy.name} /></Form.Label>
        <Form.Check id="policy-enabled" name="enabled" label="Enabled" defaultChecked={policy.enabled} />
        <Form.Label>Source CIDR<Form.Control name="source" defaultValue={match?.source} /></Form.Label>
        <Form.Label>Destination CIDR<Form.Control name="destination" defaultValue={match?.destination} /></Form.Label>
        <Form.Label>Protocol<Form.Select name="protocol" defaultValue={match?.protocol}>
          <option>tcp</option><option>udp</option>
        </Form.Select></Form.Label>
        {['from', 'to'].map(key => <Form.Label key={key}>Port {key}
          <Form.Control type="number" name={key} required defaultValue={match?.ports[key]} />
        </Form.Label>)}
        <Form.Label>Egress<Form.Select value={kind} onChange={e => setKind(e.target.value)}>
          <option>underlay</option><option>interface</option><option>tunnel</option>
        </Form.Select></Form.Label>
        {kind === 'interface' && <Form.Label>Interface
          <Form.Select key={device} required name="devId" defaultValue={egress?.devId}>
            <option value="">Select an interface</option>
            {inventory?.interfaces?.filter(i => i.devId).map(i =>
              <option key={i.devId} value={i.devId}>{i.name} ({i.devId})</option>)}
          </Form.Select>
        </Form.Label>}
        {kind === 'tunnel' && <React.Fragment key={device}>
          <Form.Label>Tunnel ID<Form.Control required pattern="[a-fA-F0-9]{24}" name="tunnel" defaultValue={egress?.tunnel} /></Form.Label>
          <Form.Label>Side<Form.Select name="side" defaultValue={egress?.side}>
            <option>A</option><option>B</option>
          </Form.Select></Form.Label>
        </React.Fragment>}
      </div>
      <Button type="submit">Save</Button>{' '}<Button variant="secondary" onClick={cancel}>Cancel</Button>
    </Form>
  </Card.Body></Card>;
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
    {status && <>
      <div>Saved: {status.saved.map(s => s.id + ' (revision ' + s.revision + ')').join(', ') || 'none'}</div>
      <div>Observed: {status.observed == null ? 'not observed yet' : JSON.stringify(status.observed)}</div>
      <div>State: {status.state} · Generation: {status.generation} {status.errorCode}</div>
    </>}
  </Card.Body></Card>;
}

export default function AppDiversions() {
  const { can } = useAuth();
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
  const mayEdit = can('appDiversions', 'put');
  const mayDelete = can('appDiversions', 'delete');
  const mayCreate = can('appDiversions', 'post');

  useEffect(() => {
    let active = true;
    probeAppDiversions().then(ok => {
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
        ({ data } = await listDiversions({ limit: 10, cursor }));
        if (!active) return;
        const items = await Promise.all(data.items.map(async row =>
          row.subject ? row : (await getDiversion(row._id)).data));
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

  if (available === false) return <Alert variant="info">App Diversion is not enabled.</Alert>;
  return <>
    <PageHeader title="App Diversion" breadcrumb={[{ label: 'Home', path: '/home' },
      { label: 'Traffic Optimization' }, { label: 'App Diversion' }]} actions={null} />
    {deviceError && <Alert variant="danger">Unable to load devices. {deviceError}</Alert>}
    {notice && <Alert variant="warning">{notice}</Alert>}
    {error && <Alert variant="danger">{error} <Button onClick={refresh}>Retry</Button></Alert>}
    {!page && !error && <p>Loading policies…</p>}
    {page && <fieldset disabled={busy}>
      {editing && (editing._id ? mayEdit : mayCreate) && <Editor devices={devices} policy={editing}
        cancel={() => setEditing(null)} save={body => mutate(() => editing._id
          ? updateDiversion(editing._id, body) : createDiversion(body))} />}
      <Card className="mb-3"><Card.Body>
        {mayCreate && !editing && <Button onClick={() => setEditing({})}>Create</Button>}
        <Table responsive hover>
          <thead><tr>{['Name', 'Enabled', 'Device', 'Subject', 'Match', 'Egress', 'Revision'].map(h => <th key={h}>{h}</th>)}
            {(mayEdit || mayDelete) && <th>Actions</th>}</tr></thead>
          <tbody>{page.items.map(row => {
            const { match, egress, _id, revision } = row;
            return <tr key={_id}>
              <td>{row.name}</td><td>{row.enabled ? 'Yes' : 'No'}</td>
              <td>{devices.find(d => idOf(d) === row.device)?.name || row.device}</td>
              <td>{row.subject.identifier}</td>
              <td>{match.source || 'any'} → {match.destination || 'any'} · {match.protocol} {match.ports.from}–{match.ports.to}</td>
              <td>{[egress.kind, egress.devId, egress.tunnel, egress.side].filter(Boolean).join(' ')}</td>
              <td>{revision}</td>
              {(mayEdit || mayDelete) && <td>
                {mayEdit && <Button disabled={!!editing} variant="link" onClick={() => setEditing(row)}>Edit</Button>}
                {mayDelete && <Button disabled={!!editing} variant="outline-danger" onClick={() => {
                  if (window.confirm('Delete policy ' + row.name + '?')) mutate(() => deleteDiversion(_id, revision));
                }}>Delete</Button>}
              </td>}
            </tr>;
          })}</tbody>
        </Table>
        {!page.items.length && <p>No policies found.</p>}
        {cursor && <Button disabled={!!editing} onClick={refresh}>First page</Button>}
        {page.nextCursor && <Button disabled={!!editing} onClick={() => setCursor(page.nextCursor)}>Next page</Button>}
      </Card.Body></Card>
    </fieldset>}
    {available && (page || version > 0) && <DeviceStatus devices={devices} version={version} />}
  </>;
}
