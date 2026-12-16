/**
 * LOOMED Trace validation (no database needed).
 * Storage, idempotency, pagination and account isolation run in
 * tests/postgres/trace.pg.test.js against real Postgres.
 */

process.env.DB_NAME = process.env.DB_NAME || 'medchat_it_test';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'ci-test-secret-1234';

jest.mock('../src/models', () => ({
  sequelize: { transaction: jest.fn() },
  TraceEvent: {},
}));

const { sanitizeEvent, ALLOWED_FIELDS } = require('../src/services/traceService');

describe('traceService.sanitizeEvent', () => {
  test('accepts a whitelisted event and normalizes route ids', () => {
    const event = sanitizeEvent({
      eventId: 'evt_1',
      traceId: 'trc_abc123',
      requestId: 'req_42',
      route: '/api/chats/8f4c8c8e-3a41-4c5f-9f3e-0d0e6b0d6a11/messages?token=secret#frag',
      component: 'api',
      eventType: 'http.request',
      result: 'ok',
      durationMs: 42,
      errorCode: 'NONE',
      policyVersion: '2026-12',
      deviceId: 'dev_phone',
      accountRef: 'acc_ref_1',
      timestamp: '2026-12-16T10:00:00.000Z',
    });
    expect(event.traceId).toBe('trc_abc123');
    expect(event.route).toBe('/api/chats/:id/messages');
    expect(event.durationMs).toBe(42);
    expect(event.clientTimestamp.toISOString()).toBe('2026-12-16T10:00:00.000Z');
  });

  test('rejects unknown fields instead of silently storing them', () => {
    expect(() =>
      sanitizeEvent({
        traceId: 'trc_1',
        eventType: 'http.request',
        messageText: 'secret patient text',
      })
    ).toThrow(/unknown field/i);
  });

  test('requires traceId and eventType', () => {
    expect(() => sanitizeEvent({ eventType: 'http.request' })).toThrow(/traceId/);
    expect(() => sanitizeEvent({ traceId: 'trc_1' })).toThrow(/eventType/);
  });

  test.each([
    [{ traceId: 'trc 1', eventType: 'http.request' }, /traceId/],
    [{ traceId: 'trc_1', eventType: 'http.request', durationMs: -1 }, /durationMs/],
    [{ traceId: 'trc_1', eventType: 'http.request', durationMs: 1.5 }, /durationMs/],
    [{ traceId: 'trc_1', eventType: 'http.request', durationMs: 999999 }, /durationMs/],
    [{ traceId: 'trc_1', eventType: 'http.request', timestamp: 'not-a-date' }, /timestamp/],
    [{ traceId: 'trc_1', eventType: 'http.request', errorCode: 'lowercase code' }, /errorCode/],
    [{ traceId: 'trc_1', eventType: 'http.request', route: 'chats/1' }, /route/],
    [{ traceId: 'trc_1', eventType: 'http.request', result: 'bad result' }, /result/],
  ])('rejects invalid payload %j', (payload, pattern) => {
    expect(() => sanitizeEvent(payload)).toThrow(pattern);
  });

  test('rejects JWT/bearer-like values and hides opaque route segments', () => {
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signaturepart';
    expect(() =>
      sanitizeEvent({ traceId: 'trc_1', eventType: 'http.request', requestId: jwt })
    ).toThrow(/tokens or secrets/);
    expect(() =>
      sanitizeEvent({ traceId: 'trc_1', eventType: 'http.request', route: `/api/x/Bearer_abcdefgh12345678` })
    ).toThrow(/tokens or secrets/);
    const event = sanitizeEvent({
      traceId: 'trc_1',
      eventType: 'http.request',
      route: '/api/files/AbCdEfGhIjKlMnOpQrStUvWxYz0123456789ABCDEFGHIJ/content',
    });
    expect(event.route).toBe('/api/files/:id/content');
  });

  test('generates an event id when the client omits it', () => {
    const event = sanitizeEvent({ traceId: 'trc_1', eventType: 'app.start' });
    expect(event.eventId).toMatch(/^evt_[0-9a-f-]{36}$/);
    expect(ALLOWED_FIELDS).not.toContain('content');
  });
});
