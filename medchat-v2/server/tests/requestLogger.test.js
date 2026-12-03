'use strict';

const logger = {
  info: jest.fn(),
  warn: jest.fn(),
};

global.logger = logger;
const requestLogger = require('../src/middleware/requestLogger');

describe('request logger security', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  function invokeRequest(headers = {}) {
    const listeners = {};
    const req = {
      headers,
      method: 'GET',
      path: '/api/auth/reset-password',
      query: { token: 'reset-secret-value', code: '123456', page: '1' },
      params: { userId: 'sensitive-user-id' },
      ip: '127.0.0.1',
      get: jest.fn(() => 'test-agent'),
      user: { id: 'user-1', role: 'patient', clinicId: 'clinic-1' },
    };
    const res = {
      statusCode: 200,
      statusMessage: 'OK',
      set: jest.fn(),
      on: jest.fn((event, callback) => { listeners[event] = callback; }),
    };
    const next = jest.fn();

    requestLogger(req, res, next);
    return { req, res, next, listeners };
  }

  test('never logs query values or route parameters', () => {
    invokeRequest();

    const serialized = JSON.stringify(logger.info.mock.calls);
    expect(serialized).not.toContain('reset-secret-value');
    expect(serialized).not.toContain('123456');
    expect(serialized).not.toContain('sensitive-user-id');
    expect(logger.info).toHaveBeenCalledWith('Incoming Request', expect.objectContaining({
      queryKeys: ['code', 'page', 'token'],
    }));
  });

  test('replaces untrusted request IDs before logging or echoing them', () => {
    const { req, res } = invokeRequest({ 'x-request-id': 'attacker\r\nforged-log-entry' });

    expect(req.requestId).toMatch(/^[0-9a-f-]{36}$/i);
    expect(res.set).toHaveBeenCalledWith('X-Request-ID', req.requestId);
    expect(JSON.stringify(logger.info.mock.calls)).not.toContain('forged-log-entry');
  });

  test('preserves valid correlation IDs and records response status without secrets', () => {
    const { req, listeners } = invokeRequest({ 'x-request-id': 'trace-123' });

    expect(req.requestId).toBe('trace-123');
    listeners.finish();

    expect(logger.info).toHaveBeenCalledWith('Request Completed', expect.objectContaining({
      requestId: 'trace-123',
      statusCode: 200,
    }));
    expect(JSON.stringify(logger.info.mock.calls)).not.toContain('reset-secret-value');
  });
});
