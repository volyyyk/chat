/**
 * Mobile sync of the local LOOMED Trace journal to POST /api/trace/events.
 *
 * Same contract as web/src/services/traceSync.js: persistent offline queue,
 * idempotent retries by eventId, batch/byte caps, exponential backoff, 400
 * event isolation, token refresh on 401/403 without losing the queue.
 */
import AsyncStorage from '@react-native-async-storage/async-storage';
import { API_BASE_URL } from '../config/config';
import { ALLOWED_TRACE_KEYS, isDeniedField, setTraceListener } from './trace';
import { getSecret } from './secureStorage';
import { authService } from './authService';

export const TRACE_SYNC_STORAGE_KEY = 'loomed.trace.sync.v1';
export const TRACE_BATCH_MAX = 50;
export const TRACE_BATCH_BYTES = 48 * 1024;
export const TRACE_MIN_INTERVAL_MS = 15000;
export const TRACE_MAX_BACKOFF_MS = 5 * 60 * 1000;
export const TRACE_SENT_LIMIT = 500;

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

export function toServerEvent(event) {
  if (!event || typeof event !== 'object') return null;
  const traceId = cleanId(event.traceId);
  const eventType = cleanId(event.eventType);
  if (!traceId || !eventType) return null;
  const out = { traceId, eventType };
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

export function takeBatch(events, maxCount = TRACE_BATCH_MAX, maxBytes = TRACE_BATCH_BYTES) {
  const batch = [];
  const rest = [];
  let bytes = 12;
  for (const event of events) {
    const size = JSON.stringify(event).length + 1;
    if (batch.length < maxCount && bytes + size <= maxBytes) {
      batch.push(event);
      bytes += size;
    } else {
      rest.push(event);
    }
  }
  return { batch, rest };
}

class HttpError extends Error {
  constructor(status, code) {
    super(code || `HTTP_${status}`);
    this.status = status;
    this.code = code || null;
  }
}

export class MobileTraceSync {
  constructor({
    log,
    storage = AsyncStorage,
    tokenProvider = () => getSecret('authToken'),
    refresh = () => authService.refreshToken(),
    fetchImpl = (...args) => fetch(...args),
    now = () => Date.now(),
    online = () => true,
    minIntervalMs = TRACE_MIN_INTERVAL_MS,
  } = {}) {
    this.log = log;
    this.storage = storage;
    this.tokenProvider = tokenProvider;
    this.refresh = refresh;
    this.fetchImpl = fetchImpl;
    this.now = now;
    this.online = online;
    this.minIntervalMs = minIntervalMs;
    this.state = this.blankState();
    this.loaded = null;
    this.flushing = null;
    this.listeners = new Set();
  }

  blankState() {
    return {
      sentIds: [],
      rejectedIds: [],
      nextAttemptAt: 0,
      failures: 0,
      lastSyncAt: 0,
      lastStatus: 'idle',
      lastError: null,
      sentTotal: 0,
    };
  }

  async init() {
    if (this.loaded) return this.loaded;
    this.loaded = (async () => {
      if (this.log && this.log.ensureLoaded) await this.log.ensureLoaded();
      try {
        const raw = await this.storage.getItem(TRACE_SYNC_STORAGE_KEY);
        const parsed = raw ? JSON.parse(raw) : null;
        if (parsed && typeof parsed === 'object') {
          const base = this.blankState();
          this.state = {
            sentIds: Array.isArray(parsed.sentIds) ? parsed.sentIds.filter((id) => typeof id === 'string').slice(-TRACE_SENT_LIMIT) : base.sentIds,
            rejectedIds: Array.isArray(parsed.rejectedIds) ? parsed.rejectedIds.filter((id) => typeof id === 'string').slice(-TRACE_SENT_LIMIT) : base.rejectedIds,
            nextAttemptAt: Number.isFinite(parsed.nextAttemptAt) ? parsed.nextAttemptAt : 0,
            failures: Number.isFinite(parsed.failures) ? parsed.failures : 0,
            lastSyncAt: Number.isFinite(parsed.lastSyncAt) ? parsed.lastSyncAt : 0,
            lastStatus: typeof parsed.lastStatus === 'string' ? parsed.lastStatus : 'idle',
            lastError: typeof parsed.lastError === 'string' ? parsed.lastError : null,
            sentTotal: Number.isFinite(parsed.sentTotal) ? parsed.sentTotal : 0,
          };
        }
      } catch {
        this.state = this.blankState();
      }
    })();
    return this.loaded;
  }

  async persist() {
    try {
      await this.storage.setItem(TRACE_SYNC_STORAGE_KEY, JSON.stringify(this.state));
    } catch {
      /* quota/offline storage failure must not break diagnostics */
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
        /* UI isolation */
      }
    }
  }

  isQueued(event) {
    return Boolean(event && event.eventId) &&
      !this.state.sentIds.includes(event.eventId) &&
      !this.state.rejectedIds.includes(event.eventId);
  }

  pending() {
    if (!this.log) return [];
    return (this.log.events || []).filter((event) => this.isQueued(event)).map(toServerEvent).filter(Boolean);
  }

  status() {
    const pending = this.log ? (this.log.events || []).filter((event) => this.isQueued(event)) : [];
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

  markSent(ids) {
    this.state.sentIds = [...new Set([...this.state.sentIds, ...ids])].slice(-TRACE_SENT_LIMIT);
  }

  markRejected(ids) {
    this.state.rejectedIds = [...new Set([...this.state.rejectedIds, ...ids])].slice(-TRACE_SENT_LIMIT);
  }

  async authorizedFetch(path, options, allowRefresh = true) {
    const token = await this.tokenProvider();
    if (!token) throw new HttpError(401, 'NO_SESSION');
    const response = await this.fetchImpl(API_BASE_URL + path, {
      ...options,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
        ...(options && options.headers),
      },
    });
    if ((response.status === 401 || response.status === 403) && allowRefresh) {
      const refreshed = await this.refresh();
      if (refreshed && refreshed.success && (refreshed.accessToken || refreshed.token)) {
        const newToken = refreshed.accessToken || refreshed.token;
        const retry = await this.fetchImpl(API_BASE_URL + path, {
          ...options,
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${newToken}`,
            ...(options && options.headers),
          },
        });
        if (!retry.ok) throw new HttpError(retry.status);
        return retry;
      }
    }
    if (!response.ok) throw new HttpError(response.status);
    return response;
  }

  async postEvents(events) {
    const response = await this.authorizedFetch('/api/trace/events', {
      method: 'POST',
      body: JSON.stringify({ events }),
    });
    try {
      return await response.json();
    } catch {
      return null;
    }
  }

  async flush({ force = false } = {}) {
    if (this.flushing) {
      this.dirty = true;
      return this.flushing;
    }
    await this.init();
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

  async failRetry(error) {
    const status = error && error.status;
    this.state.failures += 1;
    this.state.lastStatus = status === 429 ? 'rate_limited' : 'retry';
    this.state.lastError = status ? `HTTP_${status}` : 'NETWORK';
    this.state.nextAttemptAt = this.now() + this.backoff(this.state.failures);
    await this.persist();
    this.emit();
    return this.status();
  }

  async isolate(batch) {
    const rejected = [];
    for (const event of batch) {
      try {
        await this.postEvents([event]);
        this.markSent([event.eventId]);
        this.state.sentTotal += 1;
        this.state.lastStatus = 'ok';
        this.state.lastError = null;
      } catch (error) {
        const status = error && error.status;
        const permanent =
          status >= 400 && status < 500 && status !== 401 && status !== 403 && status !== 408 && status !== 429;
        if (permanent) rejected.push(event.eventId);
        else return this.failRetry(error);
      }
    }
    if (rejected.length) {
      this.markRejected(rejected);
      this.state.lastStatus = 'rejected';
      this.state.lastError = `REJECTED_${rejected.length}`;
    }
    this.state.lastSyncAt = this.now();
    await this.persist();
    this.emit();
    return this.status();
  }

  async performFlush(force) {
    const now = this.now();
    if (!this.online()) {
      this.state.lastStatus = 'offline';
      await this.persist();
      this.emit();
      return this.status();
    }
    if (!force && now < this.state.nextAttemptAt) return this.status();

    let guard = 0;
    while (guard < 20) {
      guard += 1;
      const queued = this.pending();
      if (!queued.length) break;
      const { batch } = takeBatch(queued);
      if (!batch.length) break;
      try {
        await this.postEvents(batch);
        this.markSent(batch.map((event) => event.eventId).filter(Boolean));
        this.state.sentTotal += batch.length;
        this.state.failures = 0;
        this.state.lastSyncAt = this.now();
        this.state.lastStatus = 'ok';
        this.state.lastError = null;
        this.state.nextAttemptAt = this.now() + this.minIntervalMs;
        await this.persist();
        this.emit();
        if (!force) break;
      } catch (error) {
        const status = error && error.status;
        if (status === 400 && batch.length > 1) {
          await this.isolate(batch);
          continue;
        }
        if (status === 400) {
          this.markRejected(batch.map((event) => event.eventId).filter(Boolean));
          this.state.lastStatus = 'rejected';
          this.state.lastError = (error && error.code) || 'HTTP_400';
          await this.persist();
          this.emit();
          continue;
        }
        if (status === 401 || status === 403) {
          this.state.lastStatus = 'auth_required';
          this.state.lastError = status === 401 ? 'UNAUTHORIZED' : 'FORBIDDEN';
          this.state.nextAttemptAt = this.now() + this.minIntervalMs;
          await this.persist();
          this.emit();
          break;
        }
        if (status === 413) {
          const half = Math.max(1, Math.floor(batch.length / 2));
          const { batch: small } = takeBatch(queued, half, Math.max(4096, TRACE_BATCH_BYTES / 2));
          if (small.length && small.length < batch.length) {
            try {
              await this.postEvents(small);
              this.markSent(small.map((event) => event.eventId).filter(Boolean));
              this.state.sentTotal += small.length;
              this.state.lastStatus = 'ok';
              this.state.lastError = null;
              await this.persist();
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
    await this.persist();
    this.emit();
    return this.status();
  }

  async listServer({ traceId, requestId, eventType, limit = 50, cursor } = {}) {
    await this.init();
    const params = new URLSearchParams();
    if (traceId) params.set('traceId', traceId);
    if (requestId) params.set('requestId', requestId);
    if (eventType) params.set('eventType', eventType);
    if (limit) params.set('limit', String(limit));
    if (cursor) params.set('cursor', cursor);
    const query = params.toString();
    const response = await this.authorizedFetch(`/api/trace/events${query ? `?${query}` : ''}`, { method: 'GET' });
    const payload = await response.json();
    return (payload && payload.data) || { events: [], nextCursor: null };
  }
}

let sharedSync = null;

export function getTraceSync(options = {}) {
  if (!sharedSync) sharedSync = new MobileTraceSync({ log: options.log || null, ...options });
  return sharedSync;
}

export function startTraceSync(options = {}) {
  const sync = getTraceSync(options);
  if (options.log) sync.log = options.log;
  if (options.online) sync.online = options.online;
  if (options.tokenProvider) sync.tokenProvider = options.tokenProvider;
  if (options.fetchImpl) sync.fetchImpl = options.fetchImpl;
  setTraceListener(() => { sync.flush().catch(() => {}); });
  return sync;
}
