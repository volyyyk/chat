/**
 * API client with JWT token handling
 */
import { API_URL } from '../config';

let accessToken = localStorage.getItem('authToken') || null;

export const setToken = (token) => {
  accessToken = token;
  if (token) {
    localStorage.setItem('authToken', token);
  } else {
    localStorage.removeItem('authToken');
  }
};

export const getToken = () => accessToken;

let refreshToken = localStorage.getItem('refreshToken') || null;

export const setRefreshToken = (token) => {
  refreshToken = token || null;
  if (token) {
    localStorage.setItem('refreshToken', token);
  } else {
    localStorage.removeItem('refreshToken');
  }
};

// Access tokens live ~15 min. On 401 try one refresh (rotating refresh token)
// and retry; concurrent requests share a single refresh call.
let refreshing = null;
async function tryRefresh() {
  if (!refreshToken) return false;
  if (!refreshing) {
    refreshing = (async () => {
      try {
        const res = await fetch(API_URL + '/api/auth/refresh', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ refreshToken }),
        });
        if (!res.ok) return false;
        const data = await res.json();
        if (!data.accessToken) return false;
        setToken(data.accessToken);
        if (data.refreshToken) setRefreshToken(data.refreshToken);
        return true;
      } catch (e) {
        return false;
      } finally {
        refreshing = null;
      }
    })();
  }
  return refreshing;
}

async function request(path, { method = 'GET', body, formData, auth = true, _retried = false } = {}) {
  const headers = {};
  if (auth && accessToken) headers['Authorization'] = 'Bearer ' + accessToken;
  if (body && !formData) headers['Content-Type'] = 'application/json';

  const response = await fetch(API_URL + path, {
    method,
    headers,
    body: formData || (body ? JSON.stringify(body) : undefined),
  });

  let data = null;
  try {
    data = await response.json();
  } catch (e) {
    data = null;
  }

  if (response.status === 401 && auth && !_retried && (await tryRefresh())) {
    return request(path, { method, body, formData, auth, _retried: true });
  }

  if (!response.ok) {
    const message = (data && (data.message || data.error)) || ('HTTP ' + response.status);
    const error = new Error(message);
    error.status = response.status;
    throw error;
  }
  return data;
}

export const api = {
  get: (path, opts) => request(path, { ...opts, method: 'GET' }),
  post: (path, body, opts) => request(path, { ...opts, method: 'POST', body }),
  put: (path, body, opts) => request(path, { ...opts, method: 'PUT', body }),
  delete: (path, body, opts) => request(path, { ...opts, method: 'DELETE', body }),
  upload: (path, formData) => request(path, { method: 'POST', formData, auth: true }),
  getDownloadUrl: (path) => API_URL + path + '?token=' + encodeURIComponent(accessToken || ''),
};
