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
      const { data } = await api.post('/componentCandidates/check', { deviceUuid });
      setResult(data);
    } catch (error) {
      setCheckError(error.response?.data?.error || error.message || '检查组件新版本失败');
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
      setUpgradeError(error.response?.data?.error || error.message || '组件升级下发失败');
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
            ? <><Spinner size="sm" className="me-2" />检查中...</>
            : <><FaSearch className="me-1" />检查组件新版本</>}
        </Button>
        <span className="text-muted small">
          当前组件版本: <strong>{currentVersion || 'unknown'}</strong>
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
                    发现新组件版本: {result.candidate.version}
                    {!result.allowlisted && <span className="text-warning ms-1">（设备尚未添加到组件白名单）</span>}
                  </div>
                  <div className="text-muted">
                    当前版本: {result.currentVersion || 'unknown'} / SHA256: {result.candidate.sha256}
                  </div>
                </Alert>
                <Button
                  size="sm"
                  variant="primary"
                  onClick={upgrade}
                  disabled={upgrading || dispatched}
                >
                  {upgrading
                    ? <><Spinner size="sm" className="me-2" />下发中...</>
                    : dispatched
                      ? '已下发'
                      : <><FaUpload className="me-1" />{result.allowlisted ? '手动升级' : '添加白名单并升级'}</>}
                </Button>
              </>
            ) : (
              <Alert variant="warning" className="mb-0 py-2 small">
                {registrationMismatch
                  ? `发现新组件版本 ${result.candidate.version}，但当前注册的组件候选为 ${result.registeredVersion || '无'}，不匹配；无法直接下发，请先注册/同步组件候选。`
                  : candidatePaused
                    ? '组件候选已暂停；请先恢复候选，再执行检查/升级。'
                    : !result.agentSupportsComponentInstall
                    ? 'component-install 未在控制平面启用/未确认，无法下发。'
                    : `发现新组件版本 ${result.candidate.version}，但当前 agent ${result.currentVersion || 'unknown'} 低于
                {result.minimumAgentVersion}；component-install 不能直接引导旧 agent 升级。
                需要先完成设备级/bootstrap 升级，之后再用此按钮升级。`}
              </Alert>
            )
          ) : (
            <Alert variant="secondary" className="mb-0 py-2 small">
              当前已是最新组件版本（{result.candidate?.version || '无可升级版本'}）。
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
          已下发组件升级任务 job {upgradeResult.jobId}（目标版本 {upgradeResult.version}）。请稍后在设备日志查看执行结果。
        </Alert>
      )}
    </div>
  );
}