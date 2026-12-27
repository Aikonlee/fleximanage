import api from '../services/api';

const path = '/app-diversions';

export const listDiversions = params => api.get(path, { params });
export const getDiversion = id => api.get(`${path}/${id}`);
export const createDiversion = body => api.post(path, body);
export const updateDiversion = (id, body) => api.put(`${path}/${id}`, body);
export const deleteDiversion = (id, revision) => api.delete(`${path}/${id}`, { params: { revision } });
export const getDeviceStatus = deviceId => api.get(`${path}/devices/${deviceId}/status`);

export async function probeAppDiversions() {
  try {
    return (await listDiversions({ limit: 1 })).status === 200;
  } catch {
    return false;
  }
}
