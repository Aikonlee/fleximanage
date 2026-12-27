import React, { useState } from 'react';
import { Button, Col, Form, Modal, Row } from 'react-bootstrap';

function validCidr(value) {
  const match = /^(\d{1,3}(?:\.\d{1,3}){3})\/(\d{1,2})$/.exec(value);
  return match && Number(match[2]) <= 32 && match[1].split('.').every(n => Number(n) <= 255);
}

export default function VlanSubinterfaceDialog({ interfaces, onHide, onAdd }) {
  const parents = interfaces.filter(i => !i.parentDevId && /^(pci|usb):/.test(i.devId));
  const [parentDevId, setParentDevId] = useState(parents[0]?.devId || '');
  const [tag, setTag] = useState('');
  const [customName, setCustomName] = useState(null);
  const [type, setType] = useState('LAN');
  const [cidr, setCidr] = useState('');
  const [gateway, setGateway] = useState('');
  const [routing, setRouting] = useState('NONE');
  const [submitted, setSubmitted] = useState(false);

  const vlanTag = tag ? String(Number(tag)) : '';
  const name = customName ?? (tag ? `vlan${vlanTag}` : '');
  const devId = `vlan.${vlanTag}.${parentDevId}`;
  const errors = {};
  if (!/^\d+$/.test(tag) || Number(tag) < 1 || Number(tag) > 4094) {
    errors.tag = 'Enter an integer from 1 to 4094.';
  } else if (interfaces.some(i => i.devId === devId)) {
    errors.tag = 'This VLAN ID already exists on the selected parent.';
  }
  if (!/^[a-zA-Z0-9_/.]{1,64}$/.test(name)) {
    errors.name = 'Use 1–64 letters, digits, underscores, slashes or periods.';
  }
  if (cidr.trim() ? !validCidr(cidr.trim()) : type !== 'TRUNK') {
    errors.cidr = 'Enter an IPv4 address with a mask from 0 to 32, such as 10.0.101.1/24.';
  }

  function submit(event) {
    event.preventDefault();
    setSubmitted(true);
    if (!parentDevId || Object.keys(errors).length) return;
    const [IPv4, IPv4Mask = ''] = cidr.trim().split('/');
    onAdd({
      devId, parentDevId, vlanTag, name, type, IPv4, IPv4Mask, routing,
      gateway: type === 'WAN' ? gateway.trim() : '',
    });
  }

  return (
    <Modal show onHide={onHide} centered>
      <Modal.Header closeButton><Modal.Title>Add VLAN</Modal.Title></Modal.Header>
      <Form noValidate onSubmit={submit}>
        <Modal.Body>
          <Row className="g-3">
            <Form.Group as={Col} xs={12} controlId="vlan-parent">
              <Form.Label>Parent Interface</Form.Label>
              <Form.Select value={parentDevId} disabled={!parents.length} onChange={e => setParentDevId(e.target.value)}>
                {parents.map(i => <option key={i.devId} value={i.devId}>{i.name} ({i.devId})</option>)}
              </Form.Select>
              {!parents.length && <p role="alert">No physical PCI or USB interfaces are available.</p>}
            </Form.Group>
            <Form.Group as={Col} xs={4} controlId="vlan-tag">
              <Form.Label>VLAN ID</Form.Label>
              <Form.Control type="number" min={1} max={4094} value={tag} onChange={e => setTag(e.target.value)}
                isInvalid={submitted && !!errors.tag} />
              <Form.Control.Feedback type="invalid">{submitted && errors.tag}</Form.Control.Feedback>
            </Form.Group>
            <Form.Group as={Col} xs={8} controlId="vlan-name">
              <Form.Label>Name</Form.Label>
              <Form.Control value={name} onChange={e => setCustomName(e.target.value)} isInvalid={submitted && !!errors.name} />
              <Form.Control.Feedback type="invalid">{submitted && errors.name}</Form.Control.Feedback>
            </Form.Group>
            <Form.Group as={Col} xs={4} controlId="vlan-type">
              <Form.Label>Type</Form.Label>
              <Form.Select value={type} onChange={e => setType(e.target.value)}>
                <option>WAN</option><option>LAN</option><option>TRUNK</option>
              </Form.Select>
            </Form.Group>
            <Form.Group as={Col} xs={8} controlId="vlan-ip">
              <Form.Label>IPv4 Address / Mask</Form.Label>
              <Form.Control placeholder="10.0.101.1/24" value={cidr} onChange={e => setCidr(e.target.value)}
                isInvalid={submitted && !!errors.cidr} />
              <Form.Control.Feedback type="invalid">{submitted && errors.cidr}</Form.Control.Feedback>
            </Form.Group>
            <Form.Group as={Col} xs={4} controlId="vlan-routing">
              <Form.Label>Routing</Form.Label>
              <Form.Select value={routing} onChange={e => setRouting(e.target.value)}>
                <option value="NONE">None</option><option>OSPF</option>
              </Form.Select>
            </Form.Group>
            <Form.Group as={Col} xs={8} controlId="vlan-gateway">
              <Form.Label>Gateway</Form.Label>
              <Form.Control disabled={type !== 'WAN'} value={type === 'WAN' ? gateway : ''} onChange={e => setGateway(e.target.value)} />
            </Form.Group>
          </Row>
          <Form.Text>Use Update Device to save this VLAN.</Form.Text>
        </Modal.Body>
        <Modal.Footer>
          <Button variant="secondary" onClick={onHide}>Cancel</Button>
          <Button type="submit" disabled={!parentDevId}>Add VLAN</Button>
        </Modal.Footer>
      </Form>
    </Modal>
  );
}
