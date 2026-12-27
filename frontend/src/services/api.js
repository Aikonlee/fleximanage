import config from '../config';
import axios from 'axios';
import { hasPermission, decodeJwtPayload } from '../auth/permissions';
import { getSessionToken, getRefreshToken, getSessionGeneration, rotateSessionTokens, clearSessionIfCurrent, validPayload, scopeOf } from '../auth/session';

export function inferBaseURL() {
  return (config.apiUrl).replace(/\/+$/, '');
}
const api = axios.create({ baseURL: inferBaseURL(), timeout: config.requestTimeout, headers: { 'Content-Type': 'application/json' } });
let refreshFlight;
export function refreshSession() {
  const token = getSessionToken();
  const refresh = getRefreshToken();
  const generation = getSessionGeneration();
  if (!token) return Promise.reject(new Error('No refresh session available'));
  if (refreshFlight && refreshFlight.token === token && refreshFlight.generation === generation) return refreshFlight.promise;
  const promise = api.get('/users/me', { sessionRefresh: true, withCredentials: true, headers: { Authorization: `Bearer ${token}`, ...(refresh ? { 'Refresh-Token': refresh } : {}) } }).then(response => {
    if (getSessionToken() !== token || getRefreshToken() !== refresh || getSessionGeneration() !== generation) throw new axios.CanceledError('Session changed during refresh');
    const next = response.headers['refresh-jwt'];
    const nextRefresh = response.headers['refresh-token'];
    if (!validPayload(next) || !nextRefresh) throw new Error('Incomplete refresh response');
    rotateSessionTokens(next, nextRefresh);
    return next;
  }).catch(error => {
    clearSessionIfCurrent(token, generation);
    throw error;
  }).finally(() => { if (refreshFlight?.promise === promise) refreshFlight = null; });
  refreshFlight = { token, generation, promise };
  return promise;
}
api.interceptors.request.use(async (config) => {
  if (!config.authFlow && !config.sessionRefresh) {
    const token = getSessionToken();
    const claims = decodeJwtPayload(token);
    if (token && claims?.type !== 'login' && !validPayload(token)) {
      await refreshSession();
    } else if (refreshFlight && refreshFlight.token === token && refreshFlight.generation === getSessionGeneration()) await refreshFlight.promise;
  }
  const token = getSessionToken();
  if (config.isTaskCurrent && !config.isTaskCurrent()) {
    throw new axios.CanceledError('Session changed before request');
  }
  config.sessionToken = token;
  config.sessionGeneration = getSessionGeneration();
  config.sessionScope = scopeOf(validPayload(token));
  const payload = validPayload(token);
  const resource = (config.url || '').replace(/^\/api\//, '/').split(/[/?]/).filter(Boolean)[0]?.toLowerCase();
  const domains = { jobs: 'jobs', devices: 'devices', organizations: 'organizations', tunnels: 'tunnels',
    mlpolicies: 'mlpolicies', qospolicies: 'qospolicies', firewallpolicies: 'firewallpolicies',
    vrrp: 'vrrp', peers: 'peers', pathlabels: 'pathlabels', linkmonitors: 'linkmonitors',
    devicetemplates: 'devicetemplates',
    appidentifications: 'appidentifications', tokens: 'tokens', accesstokens: 'accesstokens',
    notifications: 'notifications', notificationsconf: 'notifications', accounts: 'accounts',
    members: 'members', coupons: 'billing', appstore: 'applications', netflow: 'netflow' };
  const method = (config.method || 'get').toLowerCase();
  const isSelection = /^\/(organizations|accounts)\/select(?:\?|$)/.test(config.url || '');
  if (payload && !['get', 'head', 'options'].includes(method) && domains[resource] && !isSelection &&
      !hasPermission(payload.perms, domains[resource], method)) {
    const error = new Error('You do not have permission to perform this operation');
    error.response = { status: 403, data: { error: error.message } };
    return Promise.reject(error);
  }
  if (!config.authFlow && !config.sessionRefresh && token && validPayload(token)) config.headers.Authorization = `Bearer ${token}`;
  return config;
});
api.interceptors.response.use((response) => {
  const current = getSessionToken();
  if (response.config.sessionGeneration !== getSessionGeneration()) {
    throw new axios.CanceledError('Session changed while request was in flight');
  }
  // An old organization's slow response must neither replace its successor's JWT nor data.
  if (response.config.sessionToken && response.config.sessionToken !== current &&
      response.config.sessionScope !== scopeOf(validPayload(current))) {
    throw new axios.CanceledError('Session changed while request was in flight');
  }
  const token = response.headers['refresh-jwt'];
  const rotated = response.headers['refresh-token'];
  if (rotated && response.config.sessionToken !== current) throw new axios.CanceledError('Session changed during rotation');
  if (!response.config.authFlow && !response.config.sessionRefresh && token &&
      (response.config.sessionToken === current ||
      (current && response.config.sessionScope === scopeOf(validPayload(current))))) {
    if (rotated) rotateSessionTokens(token, rotated);
    else rotateSessionTokens(token);
  }
  return response;
}, async (error) => {
  if (error.config?.sessionRefresh) return Promise.reject(error);
  if (refreshFlight && error.config?.sessionToken === refreshFlight.token &&
      error.config?.sessionGeneration === refreshFlight.generation) {
    try { await refreshFlight.promise; } catch (_) { /* Refresh handler owns session cleanup. */ }
  }
  if (!error.config?.authFlow && error.response?.status === 401 && error.config?.sessionToken === getSessionToken() &&
      error.config?.sessionGeneration === getSessionGeneration() &&
      !/^\/users\/(login|register|verify-account|reverify-account|reset-password)/.test(error.config?.url || '')) {
    clearSessionIfCurrent(error.config.sessionToken, error.config.sessionGeneration);
  }
  return Promise.reject(error);
});
export default api;
