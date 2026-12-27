import { useEffect, useRef, useState } from 'react';
import api from '../services/api';

const path = '/vrfs';

export const listVrfs = params => api.get(path, { params });
export const getVrf = id => api.get(`${path}/${id}`);
export const createVrf = body => api.post(path, body);
export const updateVrf = (id, body) => api.put(`${path}/${id}`, body);
export const deleteVrf = (id, revision) => api.delete(`${path}/${id}`, { params: { revision } });
export const getDeviceStatus = deviceId => api.get(`${path}/devices/${deviceId}/status`);

export async function probeVrfs() {
  try {
    return (await listVrfs({ limit: 1 })).status === 200;
  } catch {
    return false;
  }
}

// Scope the shared in-flight probe to this mounted view and organization.
export function useVrfAvailability(allowed, orgId) {
  const probe = useRef(null);
  const [result, setResult] = useState(null);
  useEffect(() => {
    setResult(null);
    if (!allowed) {
      probe.current = null;
      return;
    }
    if (!probe.current || probe.current.orgId !== orgId) {
      probe.current = { orgId, promise: probeVrfs() };
    }
    let active = true;
    probe.current.promise.then(ok => {
      if (active && ok) setResult({ orgId });
    });
    return () => { active = false; };
  }, [allowed, orgId]);
  return [allowed && !!result && result.orgId === orgId, setResult];
}
