/**
 * Browser API client. Access and refresh credentials are HttpOnly cookies;
 * only transient UI state is kept in JavaScript memory.
 */
import { API_URL } from '../config';

let accessToken = null;

export const setToken = (token) => {
  accessToken = token || null;
  // Remove credentials written by older builds; never persist new JWTs in JS storage.
  localStorage.removeItem('authToken');
};

export const getToken = () => accessToken;

// Kept for old callers during migration. Refresh tokens are never readable by JS.
export const setRefreshToken = () => {
  localStorage.removeItem('refreshToken');
};

// A 401 triggers one cookie-backed refresh; concurrent requests share one rotation.
let refreshing = null;
async function tryRefresh() {
  if (!refreshing) {
    const performRefresh = async () => {
      try {
        const res = await fetch(API_URL + '/api/auth/refresh', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Requested-With': 'MedChat-Web',
          },
          credentials: 'include',
          body: '{}',
        });
        if (res.status === 401 || res.status === 403) return false;
        return res.ok ? true : null;
      } catch (e) {
        return null;
      }
    };

    // Serialize rotating refresh-cookie requests across tabs where Web Locks
    // are available; the per-tab promise below handles concurrent requests.
    const withCrossTabLock = () => {
      if (typeof navigator !== 'undefined' && navigator.locks?.request) {
        return navigator.locks.request('medchat-auth-refresh', performRefresh);
      }
      return performRefresh();
    };

    refreshing = withCrossTabLock().finally(() => {
      refreshing = null;
    });
  }
  return refreshing;
}

async function request(path, {
  method = 'GET',
  body,
  formData,
  auth = true,
  _retried = false,
} = {}) {
  const headers = {
    'X-Requested-With': 'MedChat-Web',
  };
  if (auth && accessToken) headers.Authorization = 'Bearer ' + accessToken;
  if (body && !formData) headers['Content-Type'] = 'application/json';

  const response = await fetch(API_URL + path, {
    method,
    headers,
    credentials: 'include',
    body: formData || (body ? JSON.stringify(body) : undefined),
  });

  let data = null;
  try {
    data = await response.json();
  } catch (e) {
    data = null;
  }

  if (response.status === 401 && auth && !_retried) {
    const refreshResult = await tryRefresh();
    if (refreshResult === true) {
      return request(path, { method, body, formData, auth, _retried: true });
    }
    if (refreshResult === false) {
      accessToken = null;
      window.dispatchEvent(new Event('medchat:session-expired'));
    }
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
  // Browser cookies are sent automatically for same-site downloads; never put JWTs in URLs.
  getDownloadUrl: (path) => API_URL + path,
};
