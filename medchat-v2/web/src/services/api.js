/**
 * Browser API client. Access and refresh credentials are HttpOnly cookies;
 * only transient UI state is kept in JavaScript memory.
 */
import { API_URL } from '../config.js';
import { createTraceId, normalizeRoute, traceEvent } from './trace.js';

let accessToken = null;

const nowMs = () =>
  typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now();

export const setToken = (token) => {
  accessToken = token || null;
  // A fresh sign-in re-arms session-expiry notifications.
  if (accessToken) sessionExpired = false;
  // Remove credentials written by older builds; never persist new JWTs in JS storage.
  localStorage.removeItem('authToken');
};

export const getToken = () => accessToken;

// Kept for old callers during migration. Refresh tokens are never readable by JS.
export const setRefreshToken = () => {
  localStorage.removeItem('refreshToken');
};

// The session is gone: drop the in-memory token and tell the app once. Repeated
// 401s from concurrent requests must not re-trigger listeners one after another.
let sessionExpired = false;
function expireSession() {
  accessToken = null;
  if (sessionExpired) return;
  sessionExpired = true;
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new Event('medchat:session-expired'));
  }
}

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
  trace = true,
  _retried = false,
} = {}) {
  const headers = {
    'X-Requested-With': 'MedChat-Web',
  };
  if (auth && accessToken) headers.Authorization = 'Bearer ' + accessToken;
  if (body && !formData) headers['Content-Type'] = 'application/json';
  // Один и тот же request_id уходит на сервер и остаётся в локальном журнале:
  // запрос прослеживается в логах API. Ни тело, ни заголовки не пишутся.
  const requestId = createTraceId('req');
  const traceId = createTraceId('trc');
  headers['X-Request-Id'] = requestId;
  const route = normalizeRoute(path);
  const started = nowMs();

  let response;
  try {
    response = await fetch(API_URL + path, {
      method,
      headers,
      credentials: 'include',
      body: formData || (body ? JSON.stringify(body) : undefined),
    });
  } catch (error) {
    if (trace) {
      traceEvent({
        traceId,
        requestId,
        component: 'api',
        eventType: 'http.request',
        route,
        result: 'error',
        errorCode: 'NETWORK',
        durationMs: Math.round(nowMs() - started),
      });
    }
    throw error;
  }

  let data = null;
  try {
    data = await response.json();
  } catch (e) {
    data = null;
  }

  if (response.status === 401 && auth) {
    if (!_retried) {
      const refreshResult = await tryRefresh();
      if (refreshResult === true) {
        return request(path, { method, body, formData, auth, _retried: true });
      }
      // A network failure during refresh (null) is not proof the session ended:
      // keep the session and let the caller show a retryable error.
      if (refreshResult === false) expireSession();
    } else {
      // The freshly rotated credentials were rejected too: the session is
      // over, so stop retrying and log the user out.
      expireSession();
    }
  }

  if (!response.ok) {
    const nested = data && typeof data.error === 'object' && data.error ? data.error : null;
    const serverCode = (data && (data.code || data.errorCode)) || (nested && nested.code);
    const safeCode =
      typeof serverCode === 'string' && /^[A-Z0-9_]{1,40}$/.test(serverCode) ? serverCode : null;
    if (trace) {
      traceEvent({
        traceId,
        requestId,
        component: 'api',
        eventType: 'http.request',
        route,
        result: 'error',
        errorCode: safeCode ? `HTTP_${response.status}_${safeCode}` : `HTTP_${response.status}`,
        durationMs: Math.round(nowMs() - started),
      });
    }
    const message =
      (data && typeof data.message === 'string' && data.message) ||
      (nested && typeof nested.message === 'string' && nested.message) ||
      (data && typeof data.error === 'string' && data.error) ||
      ('HTTP ' + response.status);
    const error = new Error(message);
    error.status = response.status;
    if (safeCode) error.code = safeCode;
    const retryAfterMs = retryAfterMsFrom(response);
    if (retryAfterMs !== undefined) error.retryAfterMs = retryAfterMs;
    throw error;
  }
  if (trace) {
    traceEvent({
      traceId,
      requestId,
      component: 'api',
      eventType: 'http.request',
      route,
      result: 'ok',
      durationMs: Math.round(nowMs() - started),
    });
  }
  sessionExpired = false;
  return data;
}

function retryAfterMsFrom(response) {
  const raw = response.headers && response.headers.get && response.headers.get('Retry-After');
  if (!raw) return undefined;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1000);
  const date = Date.parse(raw);
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : undefined;
}

function filenameFromDisposition(header, fallback) {
  if (!header) return fallback;
  const encoded = /filename\*=(?:UTF-8'')?([^;]+)/i.exec(header);
  if (encoded) {
    try {
      return decodeURIComponent(encoded[1].trim().replace(/^"|"$/g, ''));
    } catch (e) {
      // Malformed encoding: fall through to the plain filename below.
    }
  }
  const plain = /filename="?([^";]+)"?/i.exec(header);
  return plain ? plain[1].trim() : fallback;
}

async function putBytes(path, bytes, { auth = true, _retried = false } = {}) {
  const headers = {
    'X-Requested-With': 'MedChat-Web',
    'Content-Type': 'application/octet-stream',
  };
  if (auth && accessToken) headers.Authorization = 'Bearer ' + accessToken;

  const response = await fetch(API_URL + path, {
    method: 'PUT',
    headers,
    credentials: 'include',
    body: bytes,
  });

  if (response.status === 401 && auth) {
    if (!_retried) {
      const refreshResult = await tryRefresh();
      if (refreshResult === true) return putBytes(path, bytes, { auth, _retried: true });
      if (refreshResult === false) expireSession();
    } else {
      expireSession();
    }
  }

  let data = null;
  try {
    data = await response.json();
  } catch (e) {
    data = null;
  }

  if (!response.ok) {
    const serverCode = data && (data.code || data.errorCode);
    const safeCode = typeof serverCode === 'string' ? serverCode : null;
    const message = (data && (data.message || data.error)) || ('HTTP ' + response.status);
    const error = new Error(message);
    error.status = response.status;
    if (safeCode) error.code = safeCode;
    const retryAfterMs = retryAfterMsFrom(response);
    if (retryAfterMs !== undefined) error.retryAfterMs = retryAfterMs;
    throw error;
  }

  sessionExpired = false;
  return { status: response.status, data };
}

async function fetchBlob(path, { auth = true, _retried = false } = {}) {
  const headers = { 'X-Requested-With': 'MedChat-Web' };
  if (auth && accessToken) headers.Authorization = 'Bearer ' + accessToken;

  const response = await fetch(API_URL + path, {
    method: 'GET',
    headers,
    credentials: 'include',
  });

  if (response.status === 401 && auth) {
    if (!_retried) {
      const refreshResult = await tryRefresh();
      if (refreshResult === true) return fetchBlob(path, { auth, _retried: true });
      if (refreshResult === false) expireSession();
    } else {
      expireSession();
    }
  }

  if (!response.ok) {
    let message = 'HTTP ' + response.status;
    try {
      const data = await response.json();
      message = (data && (data.message || data.error)) || message;
    } catch (e) {
      // Binary or empty error body: keep the status line.
    }
    const error = new Error(message);
    error.status = response.status;
    const retryAfterMs = retryAfterMsFrom(response);
    if (retryAfterMs !== undefined) error.retryAfterMs = retryAfterMs;
    throw error;
  }

  sessionExpired = false;
  return {
    blob: await response.blob(),
    filename: filenameFromDisposition(
      response.headers.get('Content-Disposition'),
      'download'
    ),
  };
}

/**
 * Download a protected file through the API client.
 *
 * Plain navigation (window.open) cannot send `X-Requested-With`, which the
 * server requires for cookie-authenticated requests, so the file is fetched
 * with credentials, turned into a Blob and saved through a temporary link.
 * The object URL is always revoked.
 */
export async function downloadFile(path, fallbackName = 'download') {
  const { blob, filename } = await fetchBlob(path);
  const name = filename === 'download' ? fallbackName : filename;

  if (typeof document === 'undefined' || typeof URL.createObjectURL !== 'function') {
    throw new Error('Downloads are not available in this environment');
  }

  const objectUrl = URL.createObjectURL(blob);
  try {
    const link = document.createElement('a');
    link.href = objectUrl;
    link.download = name;
    link.rel = 'noopener';
    document.body.appendChild(link);
    link.click();
    link.remove();
  } finally {
    // Give the browser the click before releasing the buffer.
    setTimeout(() => URL.revokeObjectURL(objectUrl), 0);
  }

  return { filename: name, size: blob.size };
}

export const api = {
  get: (path, opts) => request(path, { ...opts, method: 'GET' }),
  post: (path, body, opts) => request(path, { ...opts, method: 'POST', body }),
  put: (path, body, opts) => request(path, { ...opts, method: 'PUT', body }),
  patch: (path, body, opts) => request(path, { ...opts, method: 'PATCH', body }),
  delete: (path, body, opts) => request(path, { ...opts, method: 'DELETE', body }),
  upload: (path, formData) => request(path, { method: 'POST', formData, auth: true }),
  // Browser cookies are sent automatically for same-site downloads; never put JWTs in URLs.
  getDownloadUrl: (path) => API_URL + path,
  downloadFile: (path, fallbackName) => downloadFile(path, fallbackName),
  // Сырые байты без сохранения: нужны, чтобы расшифровать файл на устройстве.
  bytes: (path, opts) => fetchBlob(path, opts),
  // Сырые байты чанка MCF2 (application/octet-stream) без JSON-обёртки.
  putBytes: (path, bytes, opts) => putBytes(path, bytes, opts),
};
