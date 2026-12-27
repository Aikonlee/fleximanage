import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Alert, Button, Form, Modal } from 'react-bootstrap';
import PageHeader from '../components/common/PageHeader';
import DataTable from '../components/common/DataTable';
import StatusBadge from '../components/common/StatusBadge';
import PermissionButton from '../components/common/PermissionButton';
import { useAuth } from '../auth/AuthContext';
import api from '../services/api';

const statuses = ['all', 'active', 'delayed', 'inactive', 'complete', 'failed'];

function created(value) {
  if (value == null || value === '') return '-';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '-' : date.toLocaleString();
}

export default function Jobs() {
  const { can } = useAuth();
  const [jobs, setJobs] = useState([]);
  const [status, setStatus] = useState('all');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [selected, setSelected] = useState(null);
  const [deleting, setDeleting] = useState(false);
  const request = useRef(0);
  const allowed = can('jobs', 'delete');

  const refresh = useCallback(async () => {
    const id = ++request.current;
    setLoading(true);
    setError('');
    try {
      const response = await api.get('/jobs', { params: { status, offset: 0, limit: 200 } });
      if (id === request.current) setJobs(response.data);
    } catch {
      if (id === request.current) setError('Unable to load jobs.');
    } finally {
      if (id === request.current) setLoading(false);
    }
  }, [status]);

  useEffect(() => {
    refresh();
  }, [refresh]);

  async function remove(id) {
    if (!allowed || !window.confirm(`Delete job ${id}?`)) return;
    setDeleting(true);
    try {
      await api.delete(`/jobs/${id}`);
      await refresh();
    } catch {
      setError('Unable to delete job.');
    } finally {
      setDeleting(false);
    }
  }

  const columns = [
    { key: '_id', label: 'ID', render: job => job._id ?? '-' },
    { key: 'type', label: 'Job', render: job => job.data?.message?.title ||
      job.data?.title || job.data?.tasks?.[0]?.title || job.type || '-' },
    { key: 'device', label: 'Device', render: ({ device, type }) =>
      device?.name || device?.hostname || device?.machineId || type || '-' },
    { key: 'state', label: 'State', render: ({ state }) => state ? <StatusBadge status={state} /> : '-' },
    { key: 'progress', label: 'Progress', render: ({ progress: value }) => value == null ? '-' : `${value}%` },
    { key: 'created_at', label: 'Created', render: job => created(job.created_at) },
    { key: 'actions', label: 'Actions', render: job => (
      <div className="d-flex gap-2">
        <Button size="sm" variant="outline-primary" onClick={() => setSelected(job)}>View</Button>
        {allowed && <PermissionButton permKey="jobs" method="delete" size="sm"
          variant="outline-danger" disabled={deleting} onClick={() => remove(job._id)}>Delete</PermissionButton>}
      </div>
    ) }
  ];

  return (
    <div className="container-fluid">
      <PageHeader title="Jobs" breadcrumb={[{ label: 'Home', path: '/' }, { label: 'Troubleshoot' }, { label: 'Jobs' }]} />
      <div className="d-flex gap-2 mb-3">
        <Form.Select aria-label="Status" className="w-auto" value={status} disabled={deleting}
          onChange={event => setStatus(event.target.value)}>
          {statuses.map(value => <option key={value} value={value}>{value[0].toUpperCase() + value.slice(1)}</option>)}
        </Form.Select>
        <Button onClick={refresh} disabled={loading || deleting}>Refresh</Button>
      </div>
      {error && <Alert variant="danger">{error} <Button variant="link" onClick={refresh}>Retry</Button></Alert>}
      {loading ? <div role="status">Loading jobs…</div> :
        !error && (jobs.length ? <DataTable columns={columns} rows={jobs} /> : <p>No jobs found.</p>)}
      <Modal show={!!selected} onHide={() => setSelected(null)} size="lg" scrollable>
        <Modal.Header closeButton><Modal.Title>Job {selected?._id}</Modal.Title></Modal.Header>
        <Modal.Body><pre>{JSON.stringify(selected, null, 2)}</pre></Modal.Body>
      </Modal>
    </div>
  );
}
