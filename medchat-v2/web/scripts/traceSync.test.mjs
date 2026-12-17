import { test } from 'node:test';
import assert from 'node:assert/strict';

globalThis.window = globalThis.window || globalThis;
globalThis.localStorage = {
  _m: new Map(),
  getItem(k) { return this._m.has(k) ? this._m.get(k) : null; },
  setItem(k, v) { this._m.set(k, String(v)); },
  removeItem(k) { this._m.delete(k); },
  clear() { this._m.clear(); },
};

const {
  TraceSync,
  TRACE_SYNC_STORAGE_KEY,
  TRACE_BATCH_MAX,
  takeBatch,
  toServerEvent,
} = await import('../src/services/traceSync.js');
const { memoryStorage } = await import('../src/services/trace.js');

const base = (extra = {}) => ({
  eventId: `evt_${Math.random().toString(16).slice(2)}`,
  traceId: 'trc_1',
  eventType: 'http.request',
  component: 'api',
  result: 'ok',
  durationMs: 12,
  route: '/api/chats/123/messages?token=secret',
  timestamp: '2026-12-16T10:00:00.000Z',
  ...extra,
});

test('toServerEvent keeps only whitelisted safe fields and strips query/ids/secrets', () => {
  const event = toServerEvent(base({
    content: 'private',
    text: 'medical',
    token: 'abc',
    messageBody: 'x',
    route: '/api/files/123?token=secret',
    requestId: 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.sig',
  }));
  assert.equal(event.content, undefined);
  assert.equal(event.text, undefined);
  assert.equal(event.token, undefined);
  assert.equal(event.messageBody, undefined);
  assert.equal(event.requestId, undefined);
  assert.equal(event.route, '/api/files/123');
  assert.equal(event.eventType, 'http.request');
  assert.equal(event.durationMs, 12);
  assert.equal(toServerEvent({ eventType: 'x' }), null);
  assert.equal(toServerEvent(base({ route: '/api/%D0%98%D0%B2%D0%B0%D0%BD' })).route, undefined);
  assert.equal(toServerEvent(base({ errorCode: 'lowercase' })).errorCode, undefined);
});

test('takeBatch respects item and byte limits', () => {
  const many = Array.from({ length: TRACE_BATCH_MAX + 5 }, (_, i) => base({ eventId: `evt_${i}` }));
  const { batch, rest } = takeBatch(many, TRACE_BATCH_MAX, 1024 * 1024);
  assert.equal(batch.length, TRACE_BATCH_MAX);
  assert.equal(rest.length, 5);
  const byteCap = takeBatch(many, 100, 300);
  assert.ok(byteCap.batch.length < many.length);
  assert.ok(JSON.stringify({ events: byteCap.batch }).length <= 300);
});

test('offline keeps queue; network failure backs off; retry is idempotent (same eventId)', async () => {
  const log = { events: [base({ eventId: 'evt_a' }), base({ eventId: 'evt_b' })] };
  const storage = memoryStorage();
  let online = false;
  let time = 1000;
  const calls = [];
  let fail = true;
  const sync = new TraceSync({
    log,
    storage,
    now: () => time,
    online: () => online,
    minIntervalMs: 1000,
    request: async (path, body) => {
      calls.push(body.events.map((e) => e.eventId));
      if (fail) {
        const error = new Error('network');
        throw error;
      }
      return { success: true };
    },
  });

  let status = await sync.flush();
  assert.equal(status.lastStatus, 'offline');
  assert.equal(status.pending, 2);
  assert.equal(calls.length, 0);

  online = true;
  status = await sync.flush();
  assert.equal(status.lastStatus, 'retry');
  assert.equal(status.pending, 2);
  assert.equal(status.lastError, 'NETWORK');
  assert.ok(status.nextAttemptAt > time);

  // Before backoff expires nothing is sent.
  status = await sync.flush();
  assert.equal(calls.length, 1);

  time += 5000;
  fail = false;
  status = await sync.flush({ force: true });
  assert.equal(status.lastStatus, 'ok');
  assert.equal(status.pending, 0);
  assert.equal(status.sentTotal, 2);
  assert.deepEqual(calls[0], ['evt_a', 'evt_b']);
  assert.deepEqual(calls[1], ['evt_a', 'evt_b']);
  const queued = storage.getItem(TRACE_SYNC_STORAGE_KEY);
  assert.match(queued, /evt_a/);
});

test('a 400 isolates the rejected event and does not loop forever', async () => {
  const log = { events: [base({ eventId: 'evt_ok' }), base({ eventId: 'evt_bad' })] };
  const storage = memoryStorage();
  const sync = new TraceSync({
    log,
    storage,
    now: () => 5000,
    minIntervalMs: 0,
    request: async (path, body) => {
      if (body.events.some((e) => e.eventId === 'evt_bad')) {
        const error = new Error('bad');
        error.status = 400;
        throw error;
      }
      return { success: true };
    },
  });
  const status = await sync.flush({ force: true });
  assert.equal(status.pending, 0);
  assert.equal(status.sentTotal, 1);
  assert.equal(status.lastStatus, 'rejected');
  assert.ok(sync.state.rejectedIds.includes('evt_bad'));
  assert.ok(sync.state.sentIds.includes('evt_ok'));
});

test('401 keeps the queue for re-login; 429 uses backoff', async () => {
  const log = { events: [base({ eventId: 'evt_auth' })] };
  const storage = memoryStorage();
  let time = 100;
  const sync = new TraceSync({
    log,
    storage,
    now: () => time,
    minIntervalMs: 1000,
    request: async () => {
      const error = new Error('unauthorized');
      error.status = 401;
      throw error;
    },
  });
  let status = await sync.flush({ force: true });
  assert.equal(status.lastStatus, 'auth_required');
  assert.equal(status.pending, 1);
  assert.equal(sync.state.sentIds.length, 0);

  sync.request = async () => {
    const error = new Error('slow down');
    error.status = 429;
    error.retryAfterMs = 4000;
    throw error;
  };
  time += 10000;
  status = await sync.flush({ force: true });
  assert.equal(status.lastStatus, 'rate_limited');
  assert.equal(status.pending, 1);
  assert.ok(status.nextAttemptAt >= time + 4000);

  sync.request = async () => {
    const error = new Error('server error');
    error.status = 503;
    throw error;
  };
  time += 60000;
  status = await sync.flush({ force: true });
  assert.equal(status.lastStatus, 'retry');
  assert.equal(status.pending, 1);
  assert.ok(status.nextAttemptAt > time);
});

test('listServer builds filters and cursor; state survives reload', async () => {
  const log = { events: [base({ eventId: 'evt_p' })] };
  const storage = memoryStorage();
  const sync = new TraceSync({
    log,
    storage,
    request: async () => { throw new Error('unused'); },
  });
  sync.markSent(['evt_p']);
  const restored = new TraceSync({ log, storage, request: async () => ({}) });
  assert.equal(restored.pending().length, 0);

  let captured = null;
  restored.listRequest = async (path) => {
    captured = path;
    return { events: [], nextCursor: null };
  };
  const data = await restored.listServer({ traceId: 'trc_1', eventType: 'http.request', limit: 25, cursor: 'abc' });
  assert.deepEqual(data, { events: [], nextCursor: null });
  assert.match(captured, /\/api\/trace\/events\?/);
  assert.match(captured, /traceId=trc_1/);
  assert.match(captured, /eventType=http\.request/);
  assert.match(captured, /limit=25/);
  assert.match(captured, /cursor=abc/);
});

test('an event recorded while a batch is in flight is sent in a follow-up pass', async () => {
  const log = { events: [base({ eventId: 'evt_first' })] };
  const calls = [];
  let reflush = null;
  const sync = new TraceSync({
    log,
    storage: memoryStorage(),
    minIntervalMs: 0,
    request: async (path, body) => {
      calls.push(body.events.map((e) => e.eventId));
      if (calls.length === 1) {
        log.events.push(base({ eventId: 'evt_late' }));
        reflush = sync.flush();
      }
      return { success: true };
    },
  });
  const status = await sync.flush({ force: true });
  await reflush;
  assert.deepEqual(calls, [['evt_first'], ['evt_late']]);
  assert.equal(status.pending, 0);
});

test('trace sync request opts out of self-tracing', async () => {
  const { api } = await import('../src/services/api.js');
  const { getTraceLog } = await import('../src/services/trace.js');
  const before = getTraceLog().events.length;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ success: true }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
  try {
    await api.post('/api/trace/events', { events: [] }, { trace: false });
    assert.equal(getTraceLog().events.length, before);
    await api.post('/api/trace/events', { events: [] });
    assert.equal(getTraceLog().events.length, before + 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
