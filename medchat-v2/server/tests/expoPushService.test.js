'use strict';

const { sendExpoPush, EXPO_TOKEN_PATTERN, MAX_BATCH_SIZE } = require('../src/services/expoPushService');

describe('Expo push adapter', () => {
  const originalFetch = global.fetch;
  const originalAccessToken = process.env.EXPO_PUSH_ACCESS_TOKEN;

  afterEach(() => {
    global.fetch = originalFetch;
    if (originalAccessToken === undefined) delete process.env.EXPO_PUSH_ACCESS_TOKEN;
    else process.env.EXPO_PUSH_ACCESS_TOKEN = originalAccessToken;
    jest.restoreAllMocks();
  });

  test('accepts only Expo push token formats', () => {
    expect(EXPO_TOKEN_PATTERN.test('ExpoPushToken[abc_123-XYZ]')).toBe(true);
    expect(EXPO_TOKEN_PATTERN.test('ExponentPushToken[abc123]')).toBe(true);
    expect(EXPO_TOKEN_PATTERN.test('https://attacker.example/token')).toBe(false);
  });

  test('does not call Expo when no valid device tokens exist', async () => {
    global.fetch = jest.fn();
    const result = await sendExpoPush([{ pushToken: 'not-a-token' }], { title: 'Test', body: 'Test' });

    expect(global.fetch).not.toHaveBeenCalled();
    expect(result).toEqual(expect.objectContaining({
      success: false,
      configured: true,
      sentCount: 0,
      failedCount: 0,
    }));
  });

  test('sends generic notification payload and reports accepted ticket', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ data: [{ status: 'ok', id: 'ticket-1' }] }),
    });

    const result = await sendExpoPush([
      { pushToken: 'ExpoPushToken[device_1]' },
    ], { title: 'New message', body: 'Open MedChat to view it', data: { type: 'message', messageText: 'private clinical text' } });

    expect(global.fetch).toHaveBeenCalledTimes(1);
    const [url, request] = global.fetch.mock.calls[0];
    expect(url).toBe('https://exp.host/--/api/v2/push/send');
    expect(request.method).toBe('POST');
    expect(JSON.parse(request.body)[0]).toEqual(expect.objectContaining({
      to: 'ExpoPushToken[device_1]',
      title: 'New message',
      body: 'Open MedChat to view it',
      data: { type: 'message' },
      priority: 'high',
    }));
    expect(result).toEqual(expect.objectContaining({
      success: true,
      sentCount: 1,
      failedCount: 0,
    }));
    expect(result).not.toHaveProperty('invalidTokens');
  });

  test('identifies unregistered devices without exposing their tokens in public results', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ data: [{ status: 'error', details: { error: 'DeviceNotRegistered' } }] }),
    });

    const result = await sendExpoPush([
      { pushToken: 'ExpoPushToken[expired_device]' },
    ], { title: 'Test', body: 'Test' });

    expect(result.invalidTokenCount).toBe(1);
    expect(result.invalidTokens).toEqual(['ExpoPushToken[expired_device]']);
  });

  test('splits large sends into Expo batches of at most 100', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ data: Array(MAX_BATCH_SIZE).fill({ status: 'ok' }) }),
    });
    const devices = Array.from({ length: MAX_BATCH_SIZE + 1 }, (_, i) => ({
      pushToken: 'ExpoPushToken[device_' + i + ']',
    }));
    global.fetch
      .mockResolvedValueOnce({ ok: true, json: async () => ({ data: Array(MAX_BATCH_SIZE).fill({ status: 'ok' }) }) })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ data: [{ status: 'ok' }] }) });

    const result = await sendExpoPush(devices, { title: 'Test', body: 'Test' });
    expect(global.fetch).toHaveBeenCalledTimes(2);
    expect(result.sentCount).toBe(MAX_BATCH_SIZE + 1);
    expect(JSON.parse(global.fetch.mock.calls[0][1].body)).toHaveLength(MAX_BATCH_SIZE);
    expect(JSON.parse(global.fetch.mock.calls[1][1].body)).toHaveLength(1);
  });
});
