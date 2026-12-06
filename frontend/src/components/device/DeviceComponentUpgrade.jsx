import React, { useState } from 'react';
import { Alert, Button, Spinner } from 'react-bootstrap';
import { FaSearch, FaUpload } from 'react-icons/fa';
import api from '../../services/api';

export default function DeviceComponentUpgrade ({ device }) {
  const deviceUuid = device?._id;
  const currentVersion = device?.versions?.agent || '';

  const [checking, setChecking] = useState(false);
  const [checkError, setCheckError] = useState('');
  const [result, setResult] = useState(null);
  const [upgrading, setUpgrading] = useState(false);
  const [upgradeError, setUpgradeError] = useState('');
  const [upgradeResult, setUpgradeResult] = useState(null);
  const [dispatched, setDispatched] = useState(false);

  const registrationMismatch = Boolean(
    result && (!result.registered || result.registeredVersion !== result.candidate.version)
  );
  const candidatePaused = Boolean(
    result && result.registered && result.registeredVersion === result.candidate.version &&
    result.candidateStatus === 'paused'
  );

  async function check () {
    if (!deviceUuid) return;
    setChecking(true);
    setCheckError('');
    setResult(null);
    setUpgradeError('');
    setUpgradeResult(null);
    setDispatched(false);
    try {
      const { data } = await api.post(
        '/componentCandidates/check',
        { deviceUuid },
        { timeout: 120_000 }
      );
      setResult(data);
    } catch (error) {
      setCheckError(error.response?.data?.error || error.message || 'Failed to check for component updates');
    } finally {
      setChecking(false);
    }
  }

  async function upgrade () {
    if (!result?.hasUpdate) return;
    setUpgrading(true);
    setUpgradeError('');
    setUpgradeResult(null);
    try {
      const { data } = await api.post('/componentCandidates/upgrade', {
        deviceUuid,
        expectedVersion: result.candidate.version,
        allowDevice: !result.allowlisted
      });
      setUpgradeResult(data);
      setDispatched(true);
      setResult(previous => previous ? { ...previous, allowlisted: true } : previous);
    } catch (error) {
      setUpgradeError(error.response?.data?.error || error.message || 'Failed to dispatch component upgrade');
    } finally {
      setUpgrading(false);
    }
  }

  return (
    <div className="component-upgrade-panel">
      <div className="d-flex align-items-center gap-2 flex-wrap">
        <Button
          size="sm"
          variant="outline-primary"
          onClick={check}
          disabled={checking || upgrading}
        >
          {checking
            ? <><Spinner size="sm" className="me-2" />Checking...</>
            : <><FaSearch className="me-1" />Check for New Component Version</>}
        </Button>
        <span className="text-muted small">
          Current Component Version: <strong>{currentVersion || 'unknown'}</strong>
        </span>
      </div>

      {checkError && (
        <Alert variant="danger" className="mt-2 mb-0 py-2 small">
          {checkError}
        </Alert>
      )}

      {result && (
        <div className="mt-2">
          {result.hasUpdate ? (
            result.canComponentUpgrade ? (
              <>
                <Alert variant="info" className="mb-2 py-2 small">
                  <div className="fw-semibold">
                    Found new component version: {result.candidate.version}
                    {!result.allowlisted && <span className="text-warning ms-1">(device is not in the component allowlist)</span>}
                  </div>
                  <div className="text-muted">
                    Current version: {result.currentVersion || 'unknown'} / SHA256: {result.candidate.sha256}
                  </div>
                </Alert>
                <Button
                  size="sm"
                  variant="primary"
                  onClick={upgrade}
                  disabled={upgrading || dispatched}
                >
                  {upgrading
                    ? <><Spinner size="sm" className="me-2" />Dispatching...</>
                    : dispatched
                      ? 'Dispatched'
                      : <><FaUpload className="me-1" />{result.allowlisted ? 'Manual upgrade' : 'Add to allowlist and upgrade'}</>}
                </Button>
              </>
            ) : (
              <Alert variant="warning" className="mb-0 py-2 small">
                {registrationMismatch
                  ? `Found new component version ${result.candidate.version}, but the currently registered component candidate is ${result.registeredVersion || 'none'}, which does not match; cannot dispatch directly. Register or sync the component candidate first.`
                  : candidatePaused
                    ? 'The component candidate is paused; resume the candidate before checking or upgrading.'
                    : !result.agentSupportsComponentInstall
                      ? 'component-install is not enabled or confirmed on the control plane; cannot dispatch.'
                      : `Found new component version ${result.candidate.version}, but the current agent ${result.currentVersion || 'unknown'} is lower than the minimum agent version ${result.minimumAgentVersion}; component-install cannot bootstrap an old agent. Complete a device-level or bootstrap upgrade first, then use this button to upgrade.`}
              </Alert>
            )
          ) : (
            <Alert variant="secondary" className="mb-0 py-2 small">
              Already on the latest component version ({result.candidate?.version || 'none available'}).
            </Alert>
          )}
        </div>
      )}

      {upgradeError && (
        <Alert variant="danger" className="mt-2 mb-0 py-2 small">
          {upgradeError}
        </Alert>
      )}

      {upgradeResult && (
        <Alert variant="success" className="mt-2 mb-0 py-2 small">
          Component upgrade job {upgradeResult.jobId} dispatched (target version {upgradeResult.version}). Check the device logs for the result later.
        </Alert>
      )}
    </div>
  );
}