import React, { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { Alert, Badge, Button, Card, ListGroup } from 'react-bootstrap';
import PageHeader from '../components/common/PageHeader';
import api from '../services/api';

async function fetchSteps() {
  const [tokenCount, { data: devices }, { data: tunnels }] = await Promise.all([
    api.get('/tokens').then(({ data }) => data.length).catch(() => 0),
    api.get('/devices?response=detailed'),
    api.get('/tunnels')
  ]);

  return [
    { title: 'Create a device token', complete: tokenCount > 0, path: '/tokens', page: 'Tokens' },
    {
      title: 'Register and approve a device',
      complete: devices.some(device => device.isApproved),
      path: '/devices', page: 'Devices'
    },
    {
      title: 'Configure interfaces',
      complete: devices.some(device => device.interfaces?.some(item => item.isAssigned === true)),
      path: '/devices', page: 'Devices'
    },
    { title: 'Create a tunnel', complete: tunnels.length > 0, path: '/tunnels', page: 'Tunnels' },
    {
      title: 'Verify connectivity',
      complete: tunnels.some(tunnel => tunnel.isActive === true || tunnel.tunnelStatus === 'Connected'),
      path: '/dashboards/network', page: 'Network Dashboard'
    }
  ];
}

export default function GettingStarted() {
  const [steps, setSteps] = useState(null);
  const [error, setError] = useState(false);
  const loading = !steps && !error;

  useEffect(() => {
    if (!loading) return;
    let current = true;
    fetchSteps().then(result => {
      if (current) setSteps(result);
    }).catch(() => {
      if (current) setError(true);
    });
    return () => { current = false; };
  }, [loading]);

  function refresh() {
    setSteps(null);
    setError(false);
  }

  return (
    <div className="p-3 p-md-4">
      <PageHeader
        title="Getting Started"
        breadcrumb={[{ label: 'Home', path: '/home' }, { label: 'Inventory' }, { label: 'Getting Started' }]}
        actions={<Button size="sm" variant="outline-secondary" disabled={loading} onClick={refresh}>Refresh</Button>}
      />
      <p>This checklist guides you through existing flexiManage pages. It does not create devices or tunnels automatically.</p>
      {loading && <p role="status">Loading checklist…</p>}
      {error && (
        <Alert variant="danger">
          Could not load the checklist.
          <Button className="ms-2" size="sm" variant="outline-danger" onClick={refresh}>Retry</Button>
        </Alert>
      )}
      {steps && (
        <Card>
          <Card.Header>{steps.filter(step => step.complete).length} of {steps.length} steps complete</Card.Header>
          <ListGroup aria-label="Getting started steps" as="ol" variant="flush" numbered>
            {steps.map(step => (
              <ListGroup.Item as="li" key={step.title} className="d-flex flex-wrap gap-2 align-items-center py-3">
                <span className="me-auto">{step.title}</span>
                <Badge bg={step.complete ? 'success' : 'secondary'}>
                  {step.complete ? 'Complete' : 'Incomplete'}
                </Badge>
                <Link to={step.path}>Open {step.page}</Link>
              </ListGroup.Item>
            ))}
          </ListGroup>
        </Card>
      )}
    </div>
  );
}
