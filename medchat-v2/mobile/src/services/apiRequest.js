/**
 * Minimal authorized JSON request helper for simple screens.
 * Throws Error(message) on non-2xx so screens can show it.
 *
 * Тот же trace-контракт, что web/src/services/api.js: request_id уходит
 * на сервер в X-Request-Id и остаётся в локальном журнале Trace, чтобы
 * запрос прослеживался в логах API. Ни тело запроса, ни заголовки, ни
 * ответ в журнал не пишутся.
 */

import { API_BASE_URL } from '../config/config';
import { createTraceId, normalizeRoute, traceEvent } from './trace';

const nowMs = () =>
  typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now();

export const apiRequest = async (token, method, path, body) => {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = 'Bearer ' + token;

  const requestId = createTraceId('req');
  const traceId = createTraceId('trc');
  headers['X-Request-Id'] = requestId;
  const route = normalizeRoute(path);
  const started = nowMs();

  let response;
  try {
    response = await fetch(API_BASE_URL + path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch (error) {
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
    throw error;
  }

  let data = null;
  try {
    data = await response.json();
  } catch (e) {
    data = null;
  }

  if (!response.ok) {
    const serverCode = data && (data.code || data.errorCode);
    const safeCode =
      typeof serverCode === 'string' && /^[A-Z0-9_]{1,40}$/.test(serverCode)
        ? serverCode
        : null;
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
    throw new Error((data && data.message) || 'Ошибка сервера (' + response.status + ')');
  }

  traceEvent({
    traceId,
    requestId,
    component: 'api',
    eventType: 'http.request',
    route,
    result: 'ok',
    durationMs: Math.round(nowMs() - started),
  });
  return data;
};

export default apiRequest;
