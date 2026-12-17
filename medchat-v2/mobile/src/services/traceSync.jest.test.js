const mockStorageMap = new Map();

jest.mock('@react-native-async-storage/async-storage', () => ({
  __esModule: true,
  default: {
    getItem: jest.fn(async (key) => (mockStorageMap.has(key) ? mockStorageMap.get(key) : null)),
    setItem: jest.fn(async (key, value) => { mockStorageMap.set(key, String(value)); }),
    removeItem: jest.fn(async (key) => { mockStorageMap.delete(key); }),
  },
}));

jest.mock('react-native', () => ({ Platform: { OS: 'android' } }), { virtual: true });

jest.mock('../config/config', () => ({ __esModule: true, API_BASE_URL: 'https://api.test' }));

jest.mock('./secureStorage', () => ({
  getSecret: jest.fn(async () => 'access-token'),
  setSecret: jest.fn(async () => {}),
  removeSecret: jest.fn(async () => {}),
}));

const mockRefresh = jest.fn(async () => ({ success: true, accessToken: 'new-token' }));
jest.mock('./authService', () => ({ authService: { refreshToken: (...args) => mockRefresh(...args) } }));

const { MobileTraceSync, TRACE_SYNC_STORAGE_KEY, takeBatch, toServerEvent } = require('./traceSync');

const makeStorage = () => {
  const map = new Map();
  return {
    getItem: jest.fn(async (key) => (map.has(key) ? map.get(key) : null)),
    setItem: jest.fn(async (key, value) => { map.set(key, String(value)); }),
    removeItem: jest.fn(async (key) => { map.delete(key); }),
  };
};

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

const response = (status, body = { success: true }) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body,
});

describe('MobileTraceSync', () => {
  beforeEach(() => {
    mockStorageMap.clear();
    mockRefresh.mockClear();
  });

  test('toServerEvent strips content, tokens and query strings', () => {
    const event = toServerEvent(base({
      content: 'private',
      text: 'medical',
      token: 'abc',
      route: '/api/files/123?token=secret',
      requestId: 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.sig',
    }));
    assertNoSecret(event);
    expect(event.route).toBe('/api/files/123');
    expect(toServerEvent({ eventType: 'x' })).toBeNull();
  });

  test('takeBatch respects max count', () => {
    const many = Array.from({ length: 55 }, (_, i) => base({ eventId: `evt_${i}` }));
    const { batch, rest } = takeBatch(many, 50, 1024 * 1024);
    expect(batch).toHaveLength(50);
    expect(rest).toHaveLength(5);
  });

  test('offline queue is kept and retries are idempotent', async () => {
    const log = { events: [base({ eventId: 'evt_a' }), base({ eventId: 'evt_b' })], ensureLoaded: async () => {} };
    const storage = makeStorage();
    let online = false;
    let time = 1000;
    const calls = [];
    let fail = true;
    const sync = new MobileTraceSync({
      log,
      storage,
      now: () => time,
      online: () => online,
      minIntervalMs: 1000,
      tokenProvider: async () => 'token',
      fetchImpl: async (url, options) => {
        calls.push(JSON.parse(options.body).events.map((e) => e.eventId));
        if (fail) throw new Error('network');
        return response(201, { success: true });
      },
    });

    let status = await sync.flush();
    expect(status.lastStatus).toBe('offline');
    expect(status.pending).toBe(2);
    expect(calls).toHaveLength(0);

    online = true;
    status = await sync.flush();
    expect(status.lastStatus).toBe('retry');
    expect(status.pending).toBe(2);

    time += 5000;
    fail = false;
    status = await sync.flush({ force: true });
    expect(status.lastStatus).toBe('ok');
    expect(status.pending).toBe(0);
    expect(calls[0]).toEqual(['evt_a', 'evt_b']);
    expect(calls[1]).toEqual(['evt_a', 'evt_b']);
    expect(storage.setItem).toHaveBeenCalledWith(TRACE_SYNC_STORAGE_KEY, expect.stringContaining('evt_a'));
  });

  test('401 refreshes token once and sends, otherwise keeps queue', async () => {
    const log = { events: [base({ eventId: 'evt_auth' })], ensureLoaded: async () => {} };
    const seenTokens = [];
    const sync = new MobileTraceSync({
      log,
      storage: makeStorage(),
      minIntervalMs: 0,
      tokenProvider: async () => 'old-token',
      refresh: mockRefresh,
      fetchImpl: async (url, options) => {
        seenTokens.push(options.headers.Authorization);
        if (options.headers.Authorization === 'Bearer old-token') return response(401);
        return response(201);
      },
    });
    const status = await sync.flush({ force: true });
    expect(mockRefresh).toHaveBeenCalledTimes(1);
    expect(seenTokens).toEqual(['Bearer old-token', 'Bearer new-token']);
    expect(status.pending).toBe(0);
    expect(status.lastStatus).toBe('ok');
  });

  test('400 isolates the rejected event; 401 without refresh keeps queue', async () => {
    const log = { events: [base({ eventId: 'evt_ok' }), base({ eventId: 'evt_bad' })], ensureLoaded: async () => {} };
    const sync = new MobileTraceSync({
      log,
      storage: makeStorage(),
      minIntervalMs: 0,
      tokenProvider: async () => 'token',
      fetchImpl: async (url, options) => {
        const events = JSON.parse(options.body).events;
        if (events.some((e) => e.eventId === 'evt_bad')) return response(400, { success: false });
        return response(201);
      },
    });
    const status = await sync.flush({ force: true });
    expect(status.pending).toBe(0);
    expect(status.sentTotal).toBe(1);
    expect(status.lastStatus).toBe('rejected');

    const log2 = { events: [base({ eventId: 'evt_locked' })], ensureLoaded: async () => {} };
    const sync2 = new MobileTraceSync({
      log: log2,
      storage: makeStorage(),
      minIntervalMs: 0,
      tokenProvider: async () => 'token',
      refresh: async () => ({ success: false }),
      fetchImpl: async () => response(401),
    });
    const status2 = await sync2.flush({ force: true });
    expect(status2.pending).toBe(1);
    expect(status2.lastStatus).toBe('auth_required');
  });
});

function assertNoSecret(event) {
  expect(event.content).toBeUndefined();
  expect(event.text).toBeUndefined();
  expect(event.token).toBeUndefined();
  expect(event.requestId).toBeUndefined();
}

describe('re-flush when events arrive during an upload', () => {
  test('a late event is sent in a follow-up pass', async () => {
    const log = { events: [base({ eventId: 'evt_first' })], ensureLoaded: async () => {} };
    const calls = [];
    let sync;
    let reflush = null;
    sync = new MobileTraceSync({
      log,
      storage: makeStorage(),
      minIntervalMs: 0,
      tokenProvider: async () => 'token',
      fetchImpl: async (url, options) => {
        calls.push(JSON.parse(options.body).events.map((e) => e.eventId));
        if (calls.length === 1) {
          log.events.push(base({ eventId: 'evt_late' }));
          reflush = sync.flush();
        }
        return response(201, { success: true });
      },
    });
    const status = await sync.flush({ force: true });
    await reflush;
    expect(calls).toEqual([['evt_first'], ['evt_late']]);
    expect(status.pending).toBe(0);
  });
});
