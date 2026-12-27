import api from '../services/api';

export const getSettings = (deviceId) => api.get(`/netflow/devices/${deviceId}/settings`);

export const saveSettings = (deviceId, body) => api.put(`/netflow/devices/${deviceId}/settings`, body);

export const getFlows = (deviceId, params) => api.get(`/netflow/devices/${deviceId}/flows`, { params });

export function toIsoMs(date) {
  return new Date(date).toISOString();
}

export async function probeNetflow() {
  try {
    const response = await api.get('/devices?response=detailed');
    const devices = response.data;
    const first = Array.isArray(devices) ? devices[0] : devices?.items?.[0] || devices?.devices?.[0];
    const deviceId = first?._id || first?.id;
    if (!deviceId) return false;
    await getSettings(deviceId);
    return true;
  } catch (_error) {
    return false;
  }
}
