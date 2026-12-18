/**
 * Sync of the local LOOMED Trace journal to POST /api/trace/events.
 *
 * Events are queued locally and uploaded in small batches; eventId makes
 * retries idempotent on the server. A network failure or retryable HTTP error
 * keeps the queue with exponential backoff (a server Retry-After hint is
 * honoured as a minimum delay), a 400 isolates the rejected event instead
 * of looping forever, and 401/403 (after the API client's refresh) leaves the
 * queue untouched until the next sign-in. Nothing here bypasses the trace
 * sanitizer: every outgoing event is validated again against the server
 * whitelist and token-like values are dropped, not sent.
 */
import { ALLOWED_TRACE_KEYS, isDeniedField, memoryStorage, setTraceListener } from './trace.js';
import { hasSessionHint } from './sessionHint.js';

async function defaultRequest(path, body) {
  const { api } = await import('./api.js');
  // The sync request itself must not create a new queued http.request event.
  return api.post(path, body, { trace: false });
}

export const TRACE_SYNC_STORAGE_KEY = 'loomed.trace.sync.v1';
export const TRACE_BATCH_MAX = 50;
export const TRACE_BATCH_BYTES = 48 * 1024;
export const TRACE_MIN_INTERVAL_MS = 15000;
export const TRACE_MAX_BACKOFF_MS = 5 * 60 * 1000;
export const TRACE_SENT_LIMIT = 500;

const AUTH_REQUIRED_CODES = new Map([
  [401, 'UNAUTHORIZED'],
  [403, 'FORBIDDEN'],
]);

const ID_RE = /^[A-Za-z0-9_.:-]+$/;
const RESULT_RE = /^[A-Za-z0-9_-]+$/;
const ERROR_CODE_RE = /^[A-Z0-9_]{1,120}$/;
const ROUTE_RE = /^\/[A-Za-z0-9_./:-]*$/;
const JWT_LIKE = /eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/;
const BEARER_LIKE = /bearer[\s._-]+[A-Za-z0-9._-]{8,}/i;

function cleanId(value, max = 120) {
  if (typeof value !== 'string' || !value || value.length > max) return undefined;
  if (!ID_RE.test(value) || JWT_LIKE.test(value) || BEARER_LIKE.test(value)) return undefined;
  return value;
}

/** Returns the server-safe subset of an event, or null if it cannot be sent. */
export function toServerEvent(event) {
  if (!event || typeof event !== 'object') return null;
  const out = {};
  const traceId = cleanId(event.traceId);
  const eventType = cleanId(event.eventType);
  if (!traceId || !eventType) return null;
  out.traceId = traceId;
  out.eventType = eventType;
  const eventId = cleanId(event.eventId);
  if (eventId) out.eventId = eventId;
  for (const key of ['requestId', 'component', 'accountRef', 'deviceId', 'policyVersion']) {
    if (isDeniedField(key)) continue;
    if (!ALLOWED_TRACE_KEYS.includes(key)) continue;
    const value = cleanId(event[key]);
    if (value) out[key] = value;
  }
  if (typeof event.timestamp === 'string') {
    const date = new Date(event.timestamp);
    if (!Number.isNaN(date.getTime())) out.timestamp = date.toISOString();
  }
  if (typeof event.durationMs === 'number' && Number.isFinite(event.durationMs) && event.durationMs >= 0) {
    out.durationMs = Math.min(Math.round(event.durationMs), 3600000);
  }
  if (typeof event.result === 'string' && event.result.length <= 40 && RESULT_RE.test(event.result)) {
    out.result = event.result;
  }
  if (typeof event.errorCode === 'string' && ERROR_CODE_RE.test(event.errorCode)) {
    out.errorCode = event.errorCode;
  }
  if (typeof event.route === 'string') {
    const clean = event.route.split('?')[0].split('#')[0];
    if (clean && clean.length <= 256 && !clean.includes('…') && ROUTE_RE.test(clean) &&
        !JWT_LIKE.test(clean) && !BEARER_LIKE.test(clean)) {
      out.route = clean;
    }
  }
  return out;
}

export function batchBytes(events) {
  return JSON.stringify({ events }).length;
}

/** Picks the next batch under both the item and byte caps. */
export function takeBatch(events, maxCount = TRACE_BATCH_MAX, maxBytes = TRACE_BATCH_BYTES) {
  const batch = [];
  const rest = [];
  let bytes = 12;
  for (const event of events) {
    const size = JSON.stringify(event).length + 1;
    if (batch.length < maxCount && bytes + size <= maxBytes) {
      batch.push(event);
      bytes += size;
    } else if (batch.length === 0) {
      return { batch: [], rest: events, oversized: event };
    } else {
      rest.push(event);
    }
  }
  return { batch, rest, oversized: null };
}

function defaultStorage() {
  try {
    if (typeof localStorage !== 'undefined') return localStorage;
  } catch {
    /* private mode */
  }
  return memoryStorage();
}

export class TraceSync {
  constructor({ log, storage, request, now = () => Date.now(), online = () => true, minIntervalMs = TRACE_MIN_INTERVAL_MS } = {}) {
    this.log = log;
    this.storage = storage || defaultStorage();
    this.request = request || defaultRequest;
    this.listRequest = null;
    this.now = now;
    this.online = online;
    this.minIntervalMs = minIntervalMs;
    this.state = this.loadState();
    this.flushing = null;
    this.listeners = new Set();
  }

  loadState() {
    try {
      const raw = this.storage.getItem(TRACE_SYNC_STORAGE_KEY);
      const parsed = raw ? JSON.parse(raw) : null;
      return {
        sentIds: Array.isArray(parsed?.sentIds) ? parsed.sentIds.filter((id) => typeof id === 'string').slice(-TRACE_SENT_LIMIT) : [],
        rejectedIds: Array.isArray(parsed?.rejectedIds) ? parsed.rejectedIds.filter((id) => typeof id === 'string').slice(-TRACE_SENT_LIMIT) : [],
        nextAttemptAt: Number.isFinite(parsed?.nextAttemptAt) ? parsed.nextAttemptAt : 0,
        failures: Number.isFinite(parsed?.failures) ? parsed.failures : 0,
        lastSyncAt: Number.isFinite(parsed?.lastSyncAt) ? parsed.lastSyncAt : 0,
        lastStatus: typeof parsed?.lastStatus === 'string' ? parsed.lastStatus : 'idle',
        lastError: typeof parsed?.lastError === 'string' ? parsed.lastError : null,
        sentTotal: Number.isFinite(parsed?.sentTotal) ? parsed.sentTotal : 0,
      };
    } catch {
      return { sentIds: [], rejectedIds: [], nextAttemptAt: 0, failures: 0, lastSyncAt: 0, lastStatus: 'idle', lastError: null, sentTotal: 0 };
    }
  }

  persist() {
    try {
      this.storage.setItem(TRACE_SYNC_STORAGE_KEY, JSON.stringify(this.state));
    } catch {
      /* quota errors must not break diagnostics */
    }
  }

  subscribe(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  emit() {
    for (const listener of this.listeners) {
      try {
        listener(this.status());
      } catch {
        /* UI listeners are isolated */
      }
    }
  }

  markSent(ids) {
    const merged = [...this.state.sentIds, ...ids].slice(-TRACE_SENT_LIMIT);
    this.state.sentIds = [...new Set(merged)];
    this.persist();
  }

  markRejected(ids) {
    const merged = [...this.state.rejectedIds, ...ids].slice(-TRACE_SENT_LIMIT);
    this.state.rejectedIds = [...new Set(merged)];
    this.persist();
  }

  isQueued(event) {
    return Boolean(event && event.eventId) &&
      !this.state.sentIds.includes(event.eventId) &&
      !this.state.rejectedIds.includes(event.eventId);
  }

  pending() {
    if (!this.log) return [];
    return this.log.events.filter((event) => this.isQueued(event)).map(toServerEvent).filter(Boolean);
  }

  status() {
    const pending = this.log ? this.log.events.filter((event) => this.isQueued(event)) : [];
    return {
      pending: pending.length,
      sentTotal: this.state.sentTotal,
      lastSyncAt: this.state.lastSyncAt,
      lastStatus: this.state.lastStatus,
      lastError: this.state.lastError,
      failures: this.state.failures,
      nextAttemptAt: this.state.nextAttemptAt,
    };
  }

  backoff(failures) {
    return Math.min(this.minIntervalMs * 2 ** Math.min(failures, 5), TRACE_MAX_BACKOFF_MS);
  }

  async flush({ force = false } = {}) {
    if (this.flushing) {
      this.dirty = true;
      return this.flushing;
    }
    this.flushing = (async () => {
      await Promise.resolve();
      let status;
      let pass = 0;
      do {
        this.dirty = false;
        status = await this.performFlush(force || pass > 0);
        pass += 1;
      } while (this.dirty && pass < 5);
      return status;
    })().finally(() => { this.flushing = null; });
    return this.flushing;
  }

  async performFlush(force) {
    const now = this.now();
    if (!this.online()) {
      this.state.lastStatus = 'offline';
      this.persist();
      this.emit();
      return this.status();
    }
    if (!force && now < this.state.nextAttemptAt) return this.status();

    let sentInRun = 0;
    let guard = 0;
    while (guard < 20) {
      guard += 1;
      const queued = this.pending();
      if (!queued.length) break;
      const { batch } = takeBatch(queued);
      if (!batch.length) break;
      try {
        await this.request('/api/trace/events', { events: batch });
        const ids = batch.map((event) => event.eventId).filter(Boolean);
        this.markSent(ids);
        sentInRun += batch.length;
        this.state.sentTotal += batch.length;
        this.state.failures = 0;
        this.state.lastSyncAt = this.now();
        this.state.lastStatus = 'ok';
        this.state.lastError = null;
        this.state.nextAttemptAt = this.now() + this.minIntervalMs;
        this.persist();
        this.emit();
        if (!force) break;
        // Manual sync may send all queued batches, still respecting the per-run cap.
        continue;
      } catch (error) {
        const status = error && error.status;
        if (status === 400 && batch.length > 1) {
          // One malformed event poisons the whole batch: isolate it.
          await this.isolate(batch);
          continue;
        }
        if (status === 400) {
          const ids = batch.map((event) => event.eventId).filter(Boolean);
          this.markRejected(ids);
          this.state.lastStatus = 'rejected';
          this.state.lastError = (error && error.code) || 'HTTP_400';
          this.persist();
          this.emit();
          continue;
        }
        const authError = AUTH_REQUIRED_CODES.get(status);
        if (authError) {
          this.state.lastStatus = 'auth_required';
          this.state.lastError = authError;
          this.state.nextAttemptAt = this.now() + this.minIntervalMs;
          this.persist();
          this.emit();
          break;
        }
        if (status === 413) {
          // Payload too large: halve the batch for the next attempt.
          const half = Math.max(1, Math.floor(batch.length / 2));
          const { batch: small } = takeBatch(queued, half, Math.max(4096, TRACE_BATCH_BYTES / 2));
          if (small.length && small.length < batch.length) {
            try {
              await this.request('/api/trace/events', { events: small });
              this.markSent(small.map((event) => event.eventId).filter(Boolean));
              this.state.sentTotal += small.length;
              sentInRun += small.length;
              this.state.lastStatus = 'ok';
              this.state.lastError = null;
              this.persist();
              this.emit();
              continue;
            } catch (retryError) {
              return this.failRetry(retryError);
            }
          }
        }
        return this.failRetry(error);
      }
    }
    if (!sentInRun && this.state.lastStatus === 'idle') {
      this.state.lastStatus = 'ok';
      this.persist();
    }
    this.emit();
    return this.status();
  }

  failRetry(error) {
    const status = error && error.status;
    const hintMs = Number(error && error.retryAfterMs);
    const throttled = Number.isFinite(hintMs) && hintMs > 0;
    this.state.failures += 1;
    this.state.lastStatus = throttled ? 'rate_limited' : 'retry';
    this.state.lastError = status ? `HTTP_${status}` : 'NETWORK';
    const delay = this.backoff(this.state.failures);
    this.state.nextAttemptAt = this.now() + (throttled ? Math.max(delay, hintMs) : delay);
    this.persist();
    this.emit();
    return this.status();
  }

  async isolate(batch) {
    const rejected = [];
    for (const event of batch) {
      try {
        await this.request('/api/trace/events', { events: [event] });
        this.markSent([event.eventId]);
        this.state.sentTotal += 1;
        this.state.lastStatus = 'ok';
        this.state.lastError = null;
      } catch (error) {
        const status = error && error.status;
        if (status === 400) {
          rejected.push(event.eventId);
        } else {
          return this.failRetry(error);
        }
      }
    }
    if (rejected.length) {
      this.markRejected(rejected);
      this.state.lastStatus = 'rejected';
      this.state.lastError = `REJECTED_${rejected.length}`;
    }
    this.state.lastSyncAt = this.now();
    this.persist();
    this.emit();
  }

  async listServer({ traceId, requestId, eventType, limit = 50, cursor } = {}) {
    const params = new URLSearchParams();
    if (traceId) params.set('traceId', traceId);
    if (requestId) params.set('requestId', requestId);
    if (eventType) params.set('eventType', eventType);
    if (limit) params.set('limit', String(limit));
    if (cursor) params.set('cursor', cursor);
    const query = params.toString();
    const path = `/api/trace/events${query ? `?${query}` : ''}`;
    if (this.listRequest) return this.listRequest(path, Object.fromEntries(params));
    const { api } = await import('./api.js');
    const response = await api.get(path);
    return (response && response.data) || { events: [], nextCursor: null };
  }

  resetForTests() {
    this.state = { sentIds: [], rejectedIds: [], nextAttemptAt: 0, failures: 0, lastSyncAt: 0, lastStatus: 'idle', lastError: null, sentTotal: 0 };
    this.persist();
  }
}

let sharedSync = null;

export function getTraceSync(options = {}) {
  if (!sharedSync) sharedSync = new TraceSync(options);
  return sharedSync;
}

export function setSharedTraceSync(sync) {
  sharedSync = sync;
}

export function startTraceSync({ log, storage, online, now, minIntervalMs, request } = {}) {
  const sync = getTraceSync();
  if (log) sync.log = log;
  if (storage) sync.storage = storage;
  if (online) sync.online = online;
  if (now) sync.now = now;
  if (minIntervalMs) sync.minIntervalMs = minIntervalMs;
  if (request) sync.request = request;
  sync.state = sync.loadState();
  // Without a completed sign-in the upload would only answer 401 and trigger
  // a useless refresh probe, so auto-flush waits until the browser has a session hint.
  const autoFlush = () => {
    if (!hasSessionHint()) return;
    sync.flush().catch(() => {});
  };
  setTraceListener(autoFlush);
  if (typeof window !== 'undefined' && !sync._eventsBound) {
    sync._eventsBound = true;
    window.addEventListener('online', autoFlush);
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') autoFlush();
      });
    }
    window.setInterval(autoFlush, 60000);
  }
  return sync;
}
