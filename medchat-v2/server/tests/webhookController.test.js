'use strict';

const crypto = require('crypto');
const WebhookController = require('../src/controllers/webhookController');

function invoke(handler) {
  const req = { body: { event: 'payment.succeeded', object: { id: 'synthetic-event' } }, headers: {} };
  const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
  const next = jest.fn();
  return Promise.resolve(handler(req, res, next)).then(() => ({ req, res, next }));
}

describe('webhook fail-closed behavior', () => {
  const originalNodeEnv = process.env.NODE_ENV;

  afterEach(() => {
    process.env.NODE_ENV = originalNodeEnv;
  });

  test.each([
    ['payment', WebhookController.handlePaymentWebhook],
    ['SMS', WebhookController.handleSMSWebhook],
    ['email', WebhookController.handleEmailWebhook],
    ['backup', WebhookController.handleBackupWebhook],
  ])('returns WEBHOOK_NOT_CONFIGURED for %s until a provider adapter exists', async (_name, handler) => {
    expect(_name).toBeTruthy();
    const { res, next } = await invoke(handler);
    expect(next).toHaveBeenCalledTimes(1);
    expect(next.mock.calls[0][0]).toMatchObject({
      statusCode: 503,
      code: 'WEBHOOK_NOT_CONFIGURED',
    });
    expect(res.status).not.toHaveBeenCalled();
  });

  test('disables the public test echo endpoint in production', async () => {
    process.env.NODE_ENV = 'production';
    const { res, next } = await invoke(WebhookController.handleTestWebhook);
    expect(next.mock.calls[0][0]).toMatchObject({ statusCode: 404, code: 'NOT_FOUND' });
    expect(res.json).not.toHaveBeenCalled();
  });

  test('keeps the test echo endpoint available outside production', async () => {
    process.env.NODE_ENV = 'test';
    const { res, next } = await invoke(WebhookController.handleTestWebhook);
    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
  });

  test('verifies HMAC signatures with constant-time comparison', () => {
    const payload = { event: 'synthetic-event', id: 'evt-1' };
    const secret = 'test-webhook-secret';
    const signature = crypto.createHmac('sha256', secret).update(JSON.stringify(payload)).digest('hex');
    expect(WebhookController.verifySignature(payload, signature, secret)).toBe(true);
    expect(WebhookController.verifySignature(payload, '00', secret)).toBe(false);
  });
});
