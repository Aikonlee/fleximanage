import { useAuth } from '../auth/AuthContext';
import { accountScopeOf } from '../auth/session';
import useSessionTask from '../auth/useSessionTask';
import PermissionButton from '../components/common/PermissionButton';
import React, { useState, useEffect, useCallback } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { Card, Form, Button, Alert, Row, Col } from 'react-bootstrap';
import { FaArrowLeft, FaSave } from 'react-icons/fa';
import api from '../services/api';
import './AddOrganization.css';

const EditOrganization = () => {
  const { payload } = useAuth();
  const { id } = useParams();
  return <OrganizationForm key={JSON.stringify([accountScopeOf(payload), id])} id={id} />;
};

const OrganizationForm = ({ id }) => {
  const navigate = useNavigate();
  const startTask = useSessionTask(accountScopeOf);
  const [loadedId, setLoadedId] = useState(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(null);
  const [success, setSuccess] = useState(null);
  
  const [formData, setFormData] = useState({
    name: '',
    description: '',
    group: '',
    encryptionMethod: 'psk',
    vxlanPort: '4789',
    tunnelRange: ''
  });

  const fetchOrganization = useCallback(async () => {
    try {
      setLoading(true);
      const response = await api.get(`/organizations/${id}`);
      const org = response.data;
      if ((org._id || org.id) !== id) throw new Error('Organization does not match request');
      setLoadedId(id);
      
      setFormData({
        name: org.name || '',
        description: org.description || '',
        group: org.group || '',
        encryptionMethod: org.encryptionMethod || 'psk',
        vxlanPort: String(org.vxlanPort || 4789),
        tunnelRange: org.tunnelRange || ''
      });
      
      setLoading(false);
    } catch (error) {
      console.error('Error fetching organization:', error);
      setError(error.message || 'Failed to fetch organization');
      setLoading(false);
    }
  }, [id]);

  useEffect(() => {
    fetchOrganization();
  }, [fetchOrganization]);

  const handleInputChange = (e) => {
    const { name, value } = e.target;
    setFormData(prev => ({
      ...prev,
      [name]: value
    }));
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    const isTaskCurrent = startTask();
    if (!loadedId || loadedId !== id || !isTaskCurrent()) return;
    setSaving(true);
    setError(null);
    setSuccess(null);

    // Validation
    if (!formData.name.trim()) {
      setError('Organization Name is required');
      setSaving(false);
      return;
    }

    if (!formData.group.trim()) {
      setError('Organization Group is required');  
      setSaving(false);
      return;
    }

    try {
      // Extract IP address from CIDR notation if provided
      let tunnelRangeIP = formData.tunnelRange.trim();
      if (tunnelRangeIP.includes('/')) {
        tunnelRangeIP = tunnelRangeIP.split('/')[0];
      }

      const payload = {
        name: formData.name.trim(),
        description: formData.description.trim(),
        group: formData.group.trim(),
        encryptionMethod: formData.encryptionMethod,
        vxlanPort: parseInt(formData.vxlanPort) || 4789,
        tunnelRange: tunnelRangeIP
      };

      const response = await api.put(`/organizations/${loadedId}`, payload, { isTaskCurrent });
      console.log('Organization updated:', response.data);
      
      setSuccess('Organization updated successfully!');
      
      // Redirect back to organizations list after a short delay
      setTimeout(() => {
        if (isTaskCurrent()) navigate('/organizations');
      }, 2000);

    } catch (error) {
      console.error('Error updating organization:', error);
      setError(error.message || 'Failed to update organization');
    } finally {
      setSaving(false);
    }
  };

  const handleBack = () => {
    navigate('/organizations');
  };

  if (loading) {
    return <div className="text-center">Loading organization...</div>;
  }

  return (
    <div className="add-organization-page">
      <div className="page-header">
        <div className="d-flex align-items-center gap-3 mb-3">
          <Button variant="outline-secondary" onClick={handleBack}>
            <FaArrowLeft className="me-2" />
            Back to Organizations
          </Button>
        </div>
        <h2>Edit Organization</h2>
        <p className="text-muted">Update organization settings</p>
      </div>

      <Card>
        <Card.Body>
          {error && (
            <Alert variant="danger" className="mb-4">
              {error}
            </Alert>
          )}
          
          {success && (
            <Alert variant="success" className="mb-4">
              {success}
            </Alert>
          )}

          <Form onSubmit={handleSubmit}>
            <Row>
              <Col md={6}>
                <Form.Group className="mb-3">
                  <Form.Label>
                    Organization Name <span className="text-danger">*</span>
                  </Form.Label>
                  <Form.Control
                    type="text"
                    name="name"
                    value={formData.name}
                    onChange={handleInputChange}
                    placeholder="Organization Name"
                    required
                    disabled={saving}
                  />
                </Form.Group>
              </Col>
              
              <Col md={6}>
                <Form.Group className="mb-3">
                  <Form.Label>
                    Organization Group <span className="text-danger">*</span>
                  </Form.Label>
                  <Form.Control
                    type="text"
                    name="group"
                    value={formData.group}
                    onChange={handleInputChange}
                    placeholder="Default"
                    required
                    disabled={saving}
                  />
                </Form.Group>
              </Col>
            </Row>

            <Form.Group className="mb-3">
              <Form.Label>Description</Form.Label>
              <Form.Control
                as="textarea"
                rows={3}
                name="description"
                value={formData.description}
                onChange={handleInputChange}
                placeholder="Description"
                disabled={saving}
              />
            </Form.Group>

            <Row>
              <Col md={6}>
                <Form.Group className="mb-3">
                  <Form.Label>Tunnels Key Exchange Method</Form.Label>
                  <Form.Select
                    name="encryptionMethod"
                    value={formData.encryptionMethod}
                    onChange={handleInputChange}
                    disabled={saving}
                  >
                    <option value="psk">PSK</option>
                    <option value="ikev2">IKEv2</option>
                    <option value="none">None</option>
                  </Form.Select>
                </Form.Group>
              </Col>
              
              <Col md={6}>
                <Form.Group className="mb-3">
                  <Form.Label>VXLAN Port</Form.Label>
                  <Form.Control
                    type="number"
                    name="vxlanPort"
                    value={formData.vxlanPort}
                    onChange={handleInputChange}
                    placeholder="4789"
                    min="1"
                    max="65535"
                    disabled={saving}
                  />
                </Form.Group>
              </Col>
            </Row>

            <Form.Group className="mb-4">
              <Form.Label>Tunnel Range</Form.Label>
              <Form.Control
                type="text"
                name="tunnelRange"
                value={formData.tunnelRange}
                onChange={handleInputChange}
                placeholder="10.100.0.0"
                disabled={saving}
              />
              <Form.Text className="text-muted">
                Base IP address for tunnel networks (e.g., 10.100.0.0). Subnet mask /16 will be applied automatically.
              </Form.Text>
            </Form.Group>

            <div className="d-flex gap-3">
              <PermissionButton permKey="organizations" method={'put'}
                type="submit" 
                variant="primary" 
                disabled={saving || !loadedId}
                className="d-flex align-items-center"
              >
                <FaSave className="me-2" />
                {saving ? 'Saving...' : 'Save Changes'}
              </PermissionButton>
              
              <Button 
                type="button" 
                variant="outline-secondary" 
                onClick={handleBack}
                disabled={saving}
              >
                Cancel
              </Button>
            </div>
          </Form>
        </Card.Body>
      </Card>
    </div>
  );
};

export default EditOrganization;
