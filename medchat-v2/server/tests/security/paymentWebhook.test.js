/**
 * Security tests: the payment webhook must authenticate the sender and must
 * never acknowledge an event it did not apply.
 *
 * The route used to accept any POST with any body, echo it back and answer 200,
 * which lets anybody tell the platform "this payment succeeded".
 */

process.env.NODE_ENV = 'test';

jest.mock('../../src/utils/logger', () => ({
  error: jest.fn(),
  warn: jest.fn(),
  info: jest.fn(),
}));

jest.mock('../../src/models', () => ({
  sequelize: { close: jest.fn() },
  User: {},
}));

const crypto = require('crypto');
const request = require('supertest');
const express = require('express');
const logger = require('../../src/utils/logger');
const webhookRoutes = require('../../src/routes/webhooks');
const { notFound, errorHandler } = require('../../src/middleware/errorHandler');

// Mirrors the body parsing in src/index.js: the raw bytes are kept for the
// payment webhook so an HMAC can be checked over exactly what was sent.
const app = express();
app.use(
  express.json({
    limit: '1mb',
    verify: (req, res, buf) => {
      if (req.originalUrl.startsWith('/api/webhooks/payment')) {
        req.rawBody = buf;
      }
    },
  })
);
app.use('/api/webhooks', webhookRoutes);
app.use(notFound);
app.use(errorHandler);

const SECRET = 'webhook-secret-for-tests';
const sign = (body, secret = SECRET) =>
  crypto.createHmac('sha256', secret).update(body).digest('hex');

const paymentEvent = (overrides = {}) =>
  JSON.stringify({
    event: 'payment.succeeded',
    object: { id: 'pay-1', status: 'succeeded', amount: { value: '500.00', currency: 'RUB' } },
    ...overrides,
  });

beforeEach(() => {
  jest.clearAllMocks();
  delete process.env.PAYMENT_WEBHOOK_SECRET;
  delete process.env.YOOMONEY_WEBHOOK_SECRET;
  delete process.env.TINKOFF_WEBHOOK_SECRET;
});

describe('payment webhook fails closed', () => {
  test('without a configured secret the event is refused with 503', async () => {
    const body = paymentEvent();
    const res = await request(app)
      .post('/api/webhooks/payment')
      .set('Content-Type', 'application/json')
      .set('X-Provider', 'yoomoney')
      .set('X-Signature', sign(body))
      .send(body);

    expect(res.status).toBe(503);
    expect(res.body.code).toBe('WEBHOOK_NOT_CONFIGURED');
  });

  test('an unknown provider is refused with 400', async () => {
    process.env.PAYMENT_WEBHOOK_SECRET = SECRET;
    const body = paymentEvent();
    const res = await request(app)
      .post('/api/webhooks/payment')
      .set('Content-Type', 'application/json')
      .set('X-Provider', 'acme-pay')
      .set('X-Signature', sign(body))
      .send(body);

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('UNKNOWN_PROVIDER');
  });
});

describe('payment webhook authenticates the sender', () => {
  beforeEach(() => {
    process.env.PAYMENT_WEBHOOK_SECRET = SECRET;
  });

  test('a missing signature is rejected with 401', async () => {
    const res = await request(app)
      .post('/api/webhooks/payment')
      .set('Content-Type', 'application/json')
      .set('X-Provider', 'yoomoney')
      .send(paymentEvent());

    expect(res.status).toBe(401);
    expect(res.body.code).toBe('INVALID_SIGNATURE');
  });

  test('a wrong signature is rejected with 401', async () => {
    const body = paymentEvent();
    const res = await request(app)
      .post('/api/webhooks/payment')
      .set('Content-Type', 'application/json')
      .set('X-Provider', 'yoomoney')
      .set('X-Signature', sign(body, 'not-the-secret'))
      .send(body);

    expect(res.status).toBe(401);
  });

  test('a signature made for another body is rejected when the body is swapped', async () => {
    const signedBody = paymentEvent({ object: { id: 'pay-1', status: 'canceled' } });
    const sentBody = paymentEvent(); // valid signature, different bytes

    const res = await request(app)
      .post('/api/webhooks/payment')
      .set('Content-Type', 'application/json')
      .set('X-Provider', 'yoomoney')
      .set('X-Signature', sign(signedBody))
      .send(sentBody);

    expect(res.status).toBe(401);
  });

  test('a signature of a different length is rejected without throwing', async () => {
    const body = paymentEvent();
    const res = await request(app)
      .post('/api/webhooks/payment')
      .set('Content-Type', 'application/json')
      .set('X-Provider', 'yoomoney')
      .set('X-Signature', 'abc')
      .send(body);

    expect(res.status).toBe(401);
  });

  test('an authenticated event that cannot be applied is not acknowledged (503)', async () => {
    const body = paymentEvent();
    const res = await request(app)
      .post('/api/webhooks/payment')
      .set('Content-Type', 'application/json')
      .set('X-Provider', 'yoomoney')
      .set('X-Signature', sign(body))
      .send(body);

    expect(res.status).toBe(503);
    expect(res.body.code).toBe('EVENT_NOT_APPLIED');
  });

  test('an authenticated unknown event is acknowledged as ignored (200)', async () => {
    const body = JSON.stringify({ event: 'payout.updated', object: {} });
    const res = await request(app)
      .post('/api/webhooks/payment')
      .set('Content-Type', 'application/json')
      .set('X-Provider', 'yoomoney')
      .set('X-Signature', sign(body))
      .send(body);

    expect(res.status).toBe(200);
    expect(res.body.ignored).toBe(true);
  });

  test('malformed JSON is refused, never acknowledged', async () => {
    // express.json rejects the body before the controller runs; the security
    // property under test is that the request gets no 2xx acknowledgement.
    const body = '{"event": "payment.succeeded",';
    const res = await request(app)
      .post('/api/webhooks/payment')
      .set('Content-Type', 'application/json')
      .set('X-Provider', 'yoomoney')
      .set('X-Signature', sign(body))
      .send(body);

    expect(res.status).toBeGreaterThanOrEqual(400);
  });

  test('the payload is never written to the log', async () => {
    const body = paymentEvent({ object: { id: 'pay-1', payer: 'secret-cardholder@example.com' } });
    await request(app)
      .post('/api/webhooks/payment')
      .set('Content-Type', 'application/json')
      .set('X-Provider', 'yoomoney')
      .set('X-Signature', sign(body))
      .send(body);

    const logged = JSON.stringify([
      ...logger.error.mock.calls,
      ...logger.warn.mock.calls,
      ...logger.info.mock.calls,
    ]);
    expect(logged).not.toContain('secret-cardholder@example.com');
  });

  test('Tinkoff events are verified with the Tinkoff token algorithm', async () => {
    process.env.TINKOFF_WEBHOOK_SECRET = 'tinkoff-password';

    const payload = {
      TerminalKey: 'T1',
      OrderId: 'order-1',
      Success: true,
      Status: 'CONFIRMED',
      Event: 'OrderStatus',
    };
    const values = Object.keys(payload)
      .sort()
      .map((key) => String(payload[key]));
    values.push('tinkoff-password');
    const token = crypto.createHash('sha256').update(values.join(''), 'utf8').digest('hex');

    const tampered = await request(app)
      .post('/api/webhooks/payment')
      .set('Content-Type', 'application/json')
      .set('X-Provider', 'tinkoff')
      .send(JSON.stringify({ ...payload, Token: 'deadbeef' }));
    expect(tampered.status).toBe(401);

    const signed = await request(app)
      .post('/api/webhooks/payment')
      .set('Content-Type', 'application/json')
      .set('X-Provider', 'tinkoff')
      .send(JSON.stringify({ ...payload, Token: token }));
    // Authentic, but nothing can apply a Tinkoff order yet.
    expect(signed.status).toBe(503);
    expect(signed.body.code).toBe('EVENT_NOT_APPLIED');
  });
});
