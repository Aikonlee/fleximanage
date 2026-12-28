import { useEffect, useRef, useState } from 'react';
import api from '../services/api';

export const getSeries = params => api.get('/network-analytics/series', { params });

export async function probeNetworkAnalytics(orgId) {
  if (!orgId) return false;
  const to = Math.floor(Date.now() / 1000 / 300) * 300;
  try {
    const response = await getSeries({
      org: orgId, scope: 'org', metric: 'rx_bps', from: to - 300, to, interval: 300, limit: 1
    });
    return response.status === 200;
  } catch {
    return false;
  }
}

// Scope the shared in-flight probe to this mounted view and organization.
export function useNetworkAnalyticsAvailability(allowed, orgId) {
  const probe = useRef(null);
  const [result, setResult] = useState(null);
  useEffect(() => {
    setResult(null);
    if (!allowed) {
      probe.current = null;
      return;
    }
    if (!probe.current || probe.current.orgId !== orgId) {
      probe.current = { orgId, promise: probeNetworkAnalytics(orgId) };
    }
    let active = true;
    probe.current.promise.then(ok => {
      if (active && ok) setResult({ orgId });
    });
    return () => { active = false; };
  }, [allowed, orgId]);
  return [allowed && !!result && result.orgId === orgId, setResult];
}
