/**
 * LOOMED Trace на мобильном клиенте: тот же контракт, что web trace.js.
 * Хранилище — фейковый AsyncStorage; проверяются sanitize, ротация,
 * аудит противоречий (ACK раньше сохранения) и форматы отчётов.
 */

const mockStorage = new Map();

jest.mock('@react-native-async-storage/async-storage', () => ({
  __esModule: true,
  default: {
    getItem: jest.fn(async (key) => (mockStorage.has(key) ? mockStorage.get(key) : null)),
    setItem: jest.fn(async (key, value) => { mockStorage.set(key, String(value)); }),
    removeItem: jest.fn(async (key) => { mockStorage.delete(key); }),
  },
}));

jest.mock('react-native', () => ({ Platform: { OS: 'android' } }), { virtual: true });

jest.mock('../config/config', () => ({
  __esModule: true,
  API_BASE_URL: 'https://api.test',
}));

const {
  TRACE_MAX_EVENTS,
  TraceLog,
  auditEvents,
  createTraceId,
  getTraceLog,
  isDeniedField,
  normalizeRoute,
  pseudonymize,
  sanitizeEvent,
  summarize,
  traceEvent,
} = require('./trace');

const makeStorage = () => {
  const map = new Map();
  return {
    getItem: jest.fn(async (key) => (map.has(key) ? map.get(key) : null)),
    setItem: jest.fn(async (key, value) => { map.set(key, String(value)); }),
    removeItem: jest.fn(async (key) => { map.delete(key); }),
  };
};

describe('trace sanitize', () => {
  test('keeps only the allowed fields and fills ids/timestamps', () => {
    const event = sanitizeEvent({
      traceId: 'trc_1',
      eventType: 'message.send',
      component: 'chat',
      result: 'ok',
      durationMs: 42,
      messageText: 'секретный текст',
      token: 'Bearer abc.def.ghi',
      password: 'hunter2',
    });
    expect(event).not.toBeNull();
    expect(Object.keys(event).sort()).toEqual(
      ['component', 'durationMs', 'eventId', 'eventType', 'result', 'timestamp', 'traceId'].sort()
    );
    expect(event.eventId).toMatch(/^evt_/);
    expect(event.timestamp).toBeTruthy();
  });

  test('drops events without traceId or eventType', () => {
    expect(sanitizeEvent({ eventType: 'orphan' })).toBeNull();
    expect(sanitizeEvent({ traceId: 'trc_1' })).toBeNull();
    expect(sanitizeEvent(null)).toBeNull();
  });

  test('redacts jwt- and bearer-like strings, truncates long values', () => {
    const event = sanitizeEvent({
      traceId: 'trc_2',
      eventType: 'api.call',
      route: `bearer eyJhbGciOiJIUzI1NiJ9.e30.abc ${'x'.repeat(300)}`,
    });
    expect(event.route).not.toMatch(/eyJ/);
    expect(event.route.endsWith('…')).toBe(true);
    expect(event.route.length).toBeLessThanOrEqual(121);
  });

  test('normalizeRoute strips query and ids', () => {
    expect(normalizeRoute('/api/chats/550e8400-e29b-41d4-a716-446655440000/messages?token=secret'))
      .toBe('/api/chats/:id/messages');
  });

  test('isDeniedField matches message-bearing names', () => {
    expect(isDeniedField('messageContent')).toBe(true);
    expect(isDeniedField('durationMs')).toBe(false);
  });

  test('pseudonymize is stable and never echoes the input', () => {
    const first = pseudonymize('account-uuid-1234');
    expect(first).toMatch(/^acct_[0-9a-f]{16}$/);
    expect(pseudonymize('account-uuid-1234')).toBe(first);
    expect(first).not.toContain('1234');
  });
});

describe('TraceLog', () => {
  test('records, rotates at the limit and persists to storage', async () => {
    const storage = makeStorage();
    const log = new TraceLog({ storage, max: 3 });
    for (let i = 0; i < 5; i += 1) {
      await log.record({ traceId: `trc_${i}`, eventType: 'e', component: 'c' });
    }
    expect(log.events).toHaveLength(3);
    expect(log.events[0].traceId).toBe('trc_2');
    expect(log.events[2].traceId).toBe('trc_4');
    await log.persist();
    const stored = JSON.parse(await storage.getItem('loomed.trace.v1'));
    expect(stored).toHaveLength(3);
  });

  test('auditEvents flags ACK after a failed save and deletion ACK before local delete', () => {
    const afterFailedSave = auditEvents([
      { traceId: 'trc_f', eventType: 'message.saved', result: 'error', errorCode: 'DB_FAILED' },
      { traceId: 'trc_f', eventType: 'message.ack', result: 'ok' },
    ]);
    expect(afterFailedSave.map((f) => f.code)).toContain('ACK_AFTER_FAILED_SAVE');

    const deletionAckFirst = auditEvents([
      { traceId: 'trc_d', eventType: 'deletion.ack', result: 'ok' },
      { traceId: 'trc_d', eventType: 'deletion.applied', result: 'ok' },
    ]);
    expect(deletionAckFirst.map((f) => f.code)).toContain('DELETION_ACK_BEFORE_LOCAL_DELETE');

    const deletionWithoutApply = auditEvents([
      { traceId: 'trc_e', eventType: 'deletion.ack', result: 'ok' },
    ]);
    expect(deletionWithoutApply.map((f) => f.code)).toContain('DELETION_ACK_BEFORE_LOCAL_DELETE');

    const properDeletion = auditEvents([
      { traceId: 'trc_g', eventType: 'deletion.applied', result: 'ok' },
      { traceId: 'trc_g', eventType: 'deletion.ack', result: 'ok' },
    ]);
    expect(properDeletion).toEqual([]);
  });

  test('auditEvents flags ACK recorded before the local save', () => {
    const findings = auditEvents([
      { traceId: 'trc_a', eventType: 'message.ack', result: 'ok', component: 'chat' },
      { traceId: 'trc_a', eventType: 'message.saved', result: 'ok', component: 'chat' },
    ]);
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({ code: 'ACK_BEFORE_LOCAL_SAVE', severity: 'critical' });
  });

  test('auditEvents flags errors without an error code', () => {
    const findings = auditEvents([
      { traceId: 'trc_b', eventType: 'file.upload', result: 'error', component: 'files' },
    ]);
    expect(findings).toHaveLength(1);
    expect(findings[0].code).toBe('ERROR_WITHOUT_CODE');
  });

  test('report json and text both render; report carries the checks', async () => {
    const storage = makeStorage();
    const log = new TraceLog({ storage });
    await log.record({ traceId: 'trc_c', eventType: 'message.saved', result: 'ok', component: 'chat' });
    await log.record({ traceId: 'trc_c', eventType: 'message.ack', result: 'ok', component: 'chat' });
    // Sanity: with the save recorded first there is no contradiction finding.
    expect(auditEvents(log.events)).toHaveLength(0);
    // The contradiction the audit exists for: ACK hits the log before any
    // local save for the same trace (events are replayed in reverse here).
    const findings = auditEvents([
      { traceId: 'trc_c', eventType: 'message.ack', result: 'ok', component: 'chat' },
      { traceId: 'trc_c', eventType: 'message.saved', result: 'ok', component: 'chat' },
    ]);
    expect(findings).toHaveLength(1);
    expect(findings[0].code).toBe('ACK_BEFORE_LOCAL_SAVE');
    const json = log.report({ format: 'json' });
    const parsed = JSON.parse(json);
    expect(parsed.traceVersion).toBe(1);
    expect(parsed.eventCount).toBe(2);
    expect(parsed.checks).toHaveLength(0);
    const text = log.report({ format: 'text' });
    expect(text).toContain('LOOMED Trace');
    expect(text).toContain('message.saved');
  });

  test('clear empties memory and storage', async () => {
    const storage = makeStorage();
    const log = new TraceLog({ storage });
    await log.record({ traceId: 'trc_d', eventType: 'e' });
    await log.clear();
    expect(log.events).toHaveLength(0);
    expect(await storage.getItem('loomed.trace.v1')).toBeNull();
  });

  test('list filters by component, result and query', async () => {
    const storage = makeStorage();
    const log = new TraceLog({ storage });
    await log.record({ traceId: 'trc_e', eventType: 'a', component: 'chat', result: 'ok' });
    await log.record({ traceId: 'trc_f', eventType: 'b', component: 'files', result: 'error', errorCode: 'E1' });
    expect(log.list({ component: 'files' })).toHaveLength(1);
    expect(log.list({ result: 'error' })[0].traceId).toBe('trc_f');
    expect(log.list({ query: 'trc_e' })).toHaveLength(1);
  });

  test('summarize counts by component and result', () => {
    const s = summarize([
      { component: 'chat', result: 'ok' },
      { component: 'chat', result: 'error' },
      { component: 'files', result: 'ok' },
    ]);
    expect(s.total).toBe(3);
    expect(s.errors).toBe(1);
    expect(s.components[0]).toEqual({ name: 'chat', count: 2 });
  });
});

describe('module helpers', () => {
  test('createTraceId is prefixed and unique enough', () => {
    const a = createTraceId();
    const b = createTraceId();
    expect(a).toMatch(/^trc_/);
    expect(a).not.toBe(b);
  });

  test('traceEvent survives a broken storage and returns null on bad input', async () => {
    const broken = {
      getItem: jest.fn(async () => { throw new Error('boom'); }),
      setItem: jest.fn(async () => { throw new Error('boom'); }),
      removeItem: jest.fn(async () => { throw new Error('boom'); }),
    };
    const log = new TraceLog({ storage: broken });
    // The storage is dead but the event stays in memory: losing diagnostics
    // because persistence failed would defeat the log's purpose.
    const saved = await log.record({ traceId: 'trc_x', eventType: 'e' });
    expect(saved).not.toBeNull();
    expect(saved.traceId).toBe('trc_x');
    expect(log.events).toHaveLength(1);
    await expect(traceEvent({ eventType: 'no-trace' })).resolves.toBeNull();
  });

  test('getTraceLog returns the same instance', () => {
    expect(getTraceLog()).toBe(getTraceLog());
    expect(TRACE_MAX_EVENTS).toBe(500);
  });
});

describe('apiRequest trace integration', () => {
  // traceEvent().record() is awaited inside apiRequest only as a fire-and-forget
  // promise: give its microtasks a tick before reading the log.
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

  beforeEach(async () => {
    global.fetch = jest.fn();
    getTraceLog().events = [];
    await getTraceLog().ensureLoaded();
  });

  afterEach(() => {
    delete global.fetch;
  });

  test('sends X-Request-Id and records an ok event with the normalized route', async () => {
    global.fetch = jest.fn(async (url, opts) => ({
      ok: true,
      status: 200,
      json: async () => ({ ok: true }),
      __headers: opts.headers,
    }));
    const { apiRequest } = require('./apiRequest');
    const data = await apiRequest(
      'tok',
      'GET',
      '/api/chats/550e8400-e29b-41d4-a716-446655440000/messages?limit=10',
    );
    expect(data).toEqual({ ok: true });
    await settle();
    const headers = global.fetch.mock.calls[0][1].headers;
    expect(headers['X-Request-Id']).toMatch(/^req_/);
    const event = getTraceLog().events[getTraceLog().events.length - 1];
    expect(event).toMatchObject({
      component: 'api',
      eventType: 'http.request',
      result: 'ok',
      route: '/api/chats/:id/messages',
      requestId: headers['X-Request-Id'],
    });
    expect(event.traceId).toMatch(/^trc_/);
  });

  test('records an error event carrying the server error code', async () => {
    global.fetch = jest.fn(async () => ({
      ok: false,
      status: 403,
      json: async () => ({ code: 'POLICY_DENIED', message: 'запрещено' }),
    }));
    const { apiRequest } = require('./apiRequest');
    await expect(apiRequest(null, 'POST', '/api/files')).rejects.toThrow('запрещено');
    await settle();
    const event = getTraceLog().events[getTraceLog().events.length - 1];
    expect(event).toMatchObject({
      component: 'api',
      eventType: 'http.request',
      result: 'error',
      route: '/api/files',
      errorCode: 'HTTP_403_POLICY_DENIED',
    });
  });

  test('a network failure is recorded with the NETWORK code and rethrown', async () => {
    global.fetch = jest.fn(async () => { throw new TypeError('Network request failed'); });
    const { apiRequest } = require('./apiRequest');
    await expect(apiRequest('tok', 'GET', '/api/users/me')).rejects.toThrow('Network request failed');
    await settle();
    const event = getTraceLog().events[getTraceLog().events.length - 1];
    expect(event).toMatchObject({
      component: 'api',
      result: 'error',
      errorCode: 'NETWORK',
      route: '/api/users/me',
    });
  });
});
