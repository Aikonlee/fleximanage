import React, { useEffect, useState } from 'react';
import api from '../../services/api';
import PermissionButton from '../common/PermissionButton';
import { Alert, Modal, Form, Button, Row, Col } from 'react-bootstrap';

export default function InterfaceDialog({ editingInterface, handleInterfaceEdit, interfaceChanges, setEditingInterface }) {
  const isPppoe = editingInterface.deviceType === 'pppoe';
  const changes = interfaceChanges[editingInterface._id];
  const effectiveAssigned = changes?.isAssigned !== undefined ? changes.isAssigned : editingInterface.isAssigned;
  const assignedWan = editingInterface.type === 'WAN' && effectiveAssigned;
  const selectedMonitor = changes?.linkMonitor !== undefined ? changes.linkMonitor : editingInterface.linkMonitor;
  const selectedQosPolicy = changes?.qosPolicy !== undefined ? changes.qosPolicy : editingInterface.qosPolicy;
  const [qosPolicies, setQosPolicies] = useState([]);
  const [monitors, setMonitors] = useState([]);

  useEffect(() => {
    if (!assignedWan) return;
    let active = true;
    async function loadMonitors() {
      try {
        const { data } = await api.get('/linkmonitors');
        if (active) setMonitors(Array.isArray(data) ? data : []);
      } catch {
        if (active) setMonitors([]);
      }
    }
    async function loadQosPolicies() {
      try {
        const { data } = await api.get('/qosPolicies');
        const policies = Array.isArray(data) ? data : data?.items;
        if (active) setQosPolicies(Array.isArray(policies) ? policies : []);
      } catch {
        if (active) setQosPolicies([]);
      }
    }
    loadMonitors();
    loadQosPolicies();
    return () => { active = false; };
  }, [assignedWan, editingInterface._id]);

  const parameterProps = {
    disabled: isPppoe,
    title: isPppoe ? "PPPoE parameters come from the device's Linux PPPoE configuration." : undefined,
  };
  return <>
<Modal show={true} onHide={() => setEditingInterface(null)} centered size="lg">
          <Modal.Header closeButton><Modal.Title>Edit {editingInterface.name}</Modal.Title></Modal.Header>
          <Modal.Body>
            {isPppoe && (
              <Alert variant="info" className="small">
                The device’s Linux PPPoE configuration manages these parameters. You cannot change them in flexiManage.
                Assignment, routing and bandwidth remain editable.
              </Alert>
            )}
            <Form>
              <Row>
                <Col md={6}>
                  <Form.Group className="mb-3">
                    <Form.Label>IPv4 Address / Mask</Form.Label>
                    <Form.Control
                      {...parameterProps}
                      type="text"
                      value={(interfaceChanges[editingInterface._id]?.IPv4 !== undefined ? interfaceChanges[editingInterface._id].IPv4 : (editingInterface.IPv4 ? `${editingInterface.IPv4}/${editingInterface.IPv4Mask || '24'}` : '')) || ''}
                      onChange={(e) => handleInterfaceEdit(editingInterface, 'IPv4', e.target.value)}
                      placeholder="e.g. 192.168.1.1/24"
                    />
                  </Form.Group>
                </Col>
                <Col md={6}>
                  <Form.Group className="mb-3">
                    <Form.Label>Gateway</Form.Label>
                    <Form.Control
                      {...parameterProps}
                      type="text"
                      value={(interfaceChanges[editingInterface._id]?.gateway !== undefined ? interfaceChanges[editingInterface._id].gateway : editingInterface.gateway) || ''}
                      onChange={(e) => handleInterfaceEdit(editingInterface, 'gateway', e.target.value)}
                      placeholder="e.g. 192.168.1.254"
                    />
                  </Form.Group>
                </Col>
              </Row>
              <Row>
                <Col md={6}>
                  <Form.Group className="mb-3">
                    <Form.Label>IPv4 Mask (Optional override)</Form.Label>
                    <Form.Control
                      {...parameterProps}
                      type="text"
                      value={(interfaceChanges[editingInterface._id]?.IPv4Mask !== undefined ? interfaceChanges[editingInterface._id].IPv4Mask : editingInterface.IPv4Mask) || ''}
                      onChange={(e) => handleInterfaceEdit(editingInterface, 'IPv4Mask', e.target.value)}
                      placeholder="e.g. 24"
                    />
                  </Form.Group>
                </Col>
                <Col md={6}>
                   <Form.Group className="mb-3"><Form.Label>Metric</Form.Label><Form.Control {...parameterProps} type="text" value={(interfaceChanges[editingInterface._id]?.metric !== undefined ? interfaceChanges[editingInterface._id].metric : editingInterface.metric) || ''} onChange={(e) => handleInterfaceEdit(editingInterface, 'metric', e.target.value)} /></Form.Group>
                </Col>
              </Row>

              <Form.Group className="mb-3"><Form.Label>Routing Protocol</Form.Label><Form.Select value={interfaceChanges[editingInterface._id]?.routing || editingInterface.routing || 'NONE'} onChange={(e) => handleInterfaceEdit(editingInterface, 'routing', e.target.value)}><option value="NONE">None</option><option value="OSPF">OSPF</option><option value="BGP">BGP</option></Form.Select></Form.Group>
              <Form.Group className="mb-3"><Form.Label>Bandwidth (Upload)</Form.Label><Form.Control type="number" value={interfaceChanges[editingInterface._id]?.bandwidthMbps?.tx || editingInterface.bandwidthMbps?.tx || ''} onChange={(e) => handleInterfaceEdit(editingInterface, 'bandwidthMbps', { ...editingInterface.bandwidthMbps, tx: e.target.value })} /></Form.Group>

              {assignedWan && monitors.length > 0 && (
                <Form.Group className="mb-3" controlId="interface-link-monitor">
                  <Form.Label>Link Monitor</Form.Label>
                  <Form.Select
                    value={selectedMonitor || ''}
                    onChange={(e) => handleInterfaceEdit(editingInterface, 'linkMonitor', e.target.value || null)}
                  >
                    <option value="">Default (built-in agent monitoring)</option>
                    {monitors.map(monitor => (
                      <option key={monitor._id} value={monitor._id}>{monitor.name}</option>
                    ))}
                  </Form.Select>
                  <Form.Text>
                    The selected link monitor is pushed to the device and used to probe WAN connectivity.
                  </Form.Text>
                </Form.Group>
              )}

              {assignedWan && qosPolicies.length > 0 && (
                <Form.Group className="mb-3" controlId="interface-qos-policy">
                  <Form.Label>QoS Policy</Form.Label>
                  <Form.Select
                    value={selectedQosPolicy || ''}
                    onChange={(e) => handleInterfaceEdit(editingInterface, 'qosPolicy', e.target.value || null)}
                  >
                    <option value="">None</option>
                    {qosPolicies.map(policy => (
                      <option key={policy._id} value={policy._id}>{policy.name}</option>
                    ))}
                  </Form.Select>
                  <Form.Text>
                    The selected QoS policy is applied to this WAN interface outbound and inbound traffic.
                  </Form.Text>
                </Form.Group>
              )}

              {/* OSPF Settings - displayed if routing is OSPF */}
              {(interfaceChanges[editingInterface._id]?.routing === 'OSPF' || (editingInterface.routing === 'OSPF' && !interfaceChanges[editingInterface._id]?.routing)) && (
                <>
                  <hr className="my-4" />
                  <h6 className="mb-3 fw-bold">OSPF Settings</h6>
                  <Row>
                    <Col md={6}>
                      <Form.Group className="mb-3">
                        <Form.Label>Area</Form.Label>
                        <Form.Control type="text" value={interfaceChanges[editingInterface._id]?.ospf?.area || editingInterface.ospf?.area || '0.0.0.0'} onChange={(e) => handleInterfaceEdit(editingInterface, 'ospf', { ...editingInterface.ospf, ...interfaceChanges[editingInterface._id]?.ospf, area: e.target.value })} />
                      </Form.Group>
                    </Col>
                    <Col md={6}>
                      <Form.Group className="mb-3">
                        <Form.Label>Cost</Form.Label>
                        <Form.Control type="number" value={interfaceChanges[editingInterface._id]?.ospf?.cost || editingInterface.ospf?.cost || '10'} onChange={(e) => handleInterfaceEdit(editingInterface, 'ospf', { ...editingInterface.ospf, ...interfaceChanges[editingInterface._id]?.ospf, cost: e.target.value })} />
                      </Form.Group>
                    </Col>
                    <Col md={6}>
                      <Form.Group className="mb-3">
                        <Form.Label>Authentication Key ID</Form.Label>
                        <Form.Control type="text" value={interfaceChanges[editingInterface._id]?.ospf?.keyId || editingInterface.ospf?.keyId || ''} onChange={(e) => handleInterfaceEdit(editingInterface, 'ospf', { ...editingInterface.ospf, ...interfaceChanges[editingInterface._id]?.ospf, keyId: e.target.value })} />
                      </Form.Group>
                    </Col>
                    <Col md={6}>
                      <Form.Group className="mb-3">
                        <Form.Label>Authentication Key</Form.Label>
                        <Form.Control type="password" maxLength={16} value={interfaceChanges[editingInterface._id]?.ospf?.key || editingInterface.ospf?.key || ''} onChange={(e) => handleInterfaceEdit(editingInterface, 'ospf', { ...editingInterface.ospf, ...interfaceChanges[editingInterface._id]?.ospf, key: e.target.value })} />
                      </Form.Group>
                    </Col>
                  </Row>
                </>
              )}
            </Form>
          </Modal.Body>
          <Modal.Footer><Button variant="secondary" onClick={() => setEditingInterface(null)}>Cancel</Button><PermissionButton permKey="devices" method={'put'} variant="primary" onClick={() => setEditingInterface(null)}>Save Locally</PermissionButton></Modal.Footer>
        </Modal>
  </>;
}
