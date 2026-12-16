import { decodeJwtPayload } from './permissions';

export const TOKEN_KEY = 'token';
const listeners = new Set();
let refreshTokenMemory = null;
let sessionGeneration = 0;

// jwtInSessionStorage is injected by the backend into window.__FLEXIWAN_SERVER_CONFIG__.
// Missing config, a missing flag, or any access error keeps the access JWT in localStorage.
function accessTokenStorage() {
  try {
    if (window.__FLEXIWAN_SERVER_CONFIG__?.jwtInSessionStorage === true) return sessionStorage;
  } catch (_err) { /* unavailable storage or config */ }
  return localStorage;
}

export const getSessionToken = () => accessTokenStorage().getItem(TOKEN_KEY);
export const getRefreshToken = () => refreshTokenMemory;
export const getSessionGeneration = () => sessionGeneration;

function writeSessionToken(token) {
  if (token) {
    const active = accessTokenStorage();
    const other = active === sessionStorage ? localStorage : sessionStorage;
    other.removeItem(TOKEN_KEY);
    active.setItem(TOKEN_KEY, token);
  } else {
    refreshTokenMemory = null;
    localStorage.removeItem(TOKEN_KEY);
    sessionStorage.removeItem(TOKEN_KEY);
    localStorage.removeItem('refreshToken');
    sessionStorage.removeItem('refreshToken');
    localStorage.removeItem('loginToken');
    sessionStorage.removeItem('loginToken');
  }
}

function notifySessionChange() {
  listeners.forEach((listener) => listener());
}

export function setSessionTokens(token, refreshToken) {
  sessionGeneration += 1;
  refreshTokenMemory = refreshToken;
  writeSessionToken(token);
  notifySessionChange();
}

export function rotateSessionTokens(token, refreshToken) {
  if (refreshToken !== undefined) refreshTokenMemory = refreshToken;
  writeSessionToken(token);
  notifySessionChange();
}

export function setSessionToken(token) {
  if (!token || getSessionToken() !== token) sessionGeneration += 1;
  writeSessionToken(token);
  notifySessionChange();
}

export function clearSession() {
  sessionGeneration += 1;
  writeSessionToken(null);
  notifySessionChange();
}

export function clearSessionIfCurrent(token, generation) {
  if (getSessionToken() !== token || getSessionGeneration() !== generation) return false;
  clearSession();
  return true;
}

export function subscribeSession(listener) {
  listeners.add(listener);
  const onStorage = (event) => {
    if (event.key === TOKEN_KEY || event.key === null) {
      sessionGeneration += 1;
      refreshTokenMemory = null;
      listener();
    }
  };
  window.addEventListener('storage', onStorage);
  return () => {
    listeners.delete(listener);
    window.removeEventListener('storage', onStorage);
  };
}
export function validPayload(token) {
  const payload = decodeJwtPayload(token);
  return payload && payload.type !== 'login' && Number.isFinite(payload.exp) && payload.exp * 1000 > Date.now()
    ? payload : null;
}
export const scopeOf = (payload) => JSON.stringify([payload?._id, payload?.account, payload?.org]);
export const accountScopeOf = (payload) => JSON.stringify([payload?._id, payload?.account]);
