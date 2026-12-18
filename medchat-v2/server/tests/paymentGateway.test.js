'use strict';

const http = require('http');
const crypto = require('crypto');

jest.mock('../src/models', () => ({
  sequelize: {},
  Transaction: {
    create: jest.fn(),
    findOne: jest.fn(),
  },
}));

const models = require('../src/models');
const paymentGateway = require('../src/services/paymentGateway');
const PaymentGatewayController = require('../src/controllers/paymentGatewayController');
const WebhookController = require('../src/controllers/webhookController');

const ENV = {
  ykShop: 'YOOKASSA_SHOP_ID',
  ykSecret: 'YOOKASSA_SECRET_KEY',
  ykUrl: 'YOOKASSA_API_URL',
  stripeKey: 'STRIPE_SECRET_KEY',
  stripeUrl: 'STRIPE_API_URL',
  sbpUrl: 'SBP_API_URL',
  sbpKey: 'SBP_API_KEY',
  sbpMerchant: 'SBP_MERCHANT_ID',
};
const setEnv = (name, value) => { process.env[name] = value; };
const clearEnv = () => { for (const name of Object.values(ENV)) delete process.env[name]; };

let server;
let baseUrl;
let lastRequest;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      lastRequest = { method: req.method, url: req.url, headers: req.headers, body };
      res.setHeader('Content-Type', 'application/json');
      if (req.url.endsWith('/payments')) {
        res.end(JSON.stringify({ id: 'yk-pay-1', status: 'pending', confirmation: { confirmation_url: 'https://yookassa.test/pay/1' } }));
      } else if (req.url.endsWith('/checkout/sessions')) {
        res.end(JSON.stringify({ id: 'cs_test_1', url: 'https://checkout.stripe.test/1', status: 'open' }));
      } else if (req.url.endsWith('/qr')) {
        res.end(JSON.stringify({ qrId: 'sbp-qr-1', qrUrl: 'https://sbp.test/qr/1', status: 'pending' }));
      } else {
        res.statusCode = 404;
        res.end('{}');
      }
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
});

beforeEach(() => {
  lastRequest = null;
  clearEnv();
  jest.clearAllMocks();
});

function callController(handler, req) {
  return new Promise((resolve) => {
    const res = {
      statusCode: 200,
      body: null,
      status(code) { this.statusCode = code; return this; },
      json(payload) { this.body = payload; resolve({ res: this, nextError: null }); },
    };
    handler(req, res, (error) => resolve({ res, nextError: error }));
  });
}

describe('paymentGateway providers', () => {
  test('reports configured providers without exposing secrets', () => {
    setEnv(ENV.stripeKey, 'test-stripe-token');
    const status = paymentGateway.providersStatus();
    const stripe = status.find((p) => p.id === 'stripe');
    const yookassa = status.find((p) => p.id === 'yookassa');
    expect(stripe.configured).toBe(true);
    expect(yookassa.configured).toBe(false);
    expect(JSON.stringify(status)).not.toContain('test-stripe-token');
  });

  test('YooKassa payment sends Basic auth, idempotence key and amount', async () => {
    setEnv(ENV.ykShop, 'shop-1');
    setEnv(ENV.ykSecret, 'test-yk-secret');
    setEnv(ENV.ykUrl, `${baseUrl}/v3`);
    const result = await paymentGateway.createYookassaPayment({
      amount: 1000,
      currency: 'RUB',
      description: 'Приём врача',
      returnUrl: 'https://app.test/return',
      metadata: { transactionId: 't1' },
    });
    expect(result).toMatchObject({
      provider: 'yookassa',
      providerTransactionId: 'yk-pay-1',
      confirmationUrl: 'https://yookassa.test/pay/1',
    });
    const sent = JSON.parse(lastRequest.body);
    expect(sent.amount).toEqual({ value: '1000.00', currency: 'RUB' });
    expect(sent.confirmation.return_url).toBe('https://app.test/return');
    expect(lastRequest.headers['idempotence-key']).toBeTruthy();
    expect(lastRequest.headers.authorization).toBe(`Basic ${Buffer.from('shop-1:test-yk-secret').toString('base64')}`);
  });

  test('Stripe Checkout sends form data with minor units', async () => {
    setEnv(ENV.stripeKey, 'test-stripe-token');
    setEnv(ENV.stripeUrl, baseUrl);
    const result = await paymentGateway.createStripeCheckoutSession({
      amount: 1500,
      currency: 'RUB',
      description: 'Подписка',
      successUrl: 'https://app.test/ok',
      cancelUrl: 'https://app.test/cancel',
      metadata: { transactionId: 't2' },
    });
    expect(result).toMatchObject({ provider: 'stripe', providerTransactionId: 'cs_test_1', confirmationUrl: 'https://checkout.stripe.test/1' });
    const params = new URLSearchParams(lastRequest.body);
    expect(params.get('mode')).toBe('payment');
    expect(params.get('line_items[0][price_data][unit_amount]')).toBe('150000');
    expect(params.get('line_items[0][price_data][currency]')).toBe('rub');
    expect(params.get('client_reference_id')).toBe('t2');
    expect(lastRequest.headers.authorization).toBe('Bearer test-stripe-token');
  });

  test('SBP QR provider posts merchant payload and Bearer key', async () => {
    setEnv(ENV.sbpUrl, baseUrl);
    setEnv(ENV.sbpKey, 'test-sbp-token');
    setEnv(ENV.sbpMerchant, 'merchant-1');
    const result = await paymentGateway.createSbpQrPayment({ amount: 500, currency: 'RUB' });
    expect(result).toMatchObject({ provider: 'sbp', providerTransactionId: 'sbp-qr-1', confirmationUrl: 'https://sbp.test/qr/1' });
    const sent = JSON.parse(lastRequest.body);
    expect(sent).toEqual(expect.objectContaining({ merchantId: 'merchant-1', amount: 50000, currency: 'RUB' }));
    expect(lastRequest.headers.authorization).toBe('Bearer test-sbp-token');
  });

  test('unconfigured provider throws PAYMENT_PROVIDER_NOT_CONFIGURED', async () => {
    await expect(paymentGateway.createStripeCheckoutSession({ amount: 10 })).rejects.toMatchObject({
      status: 503,
      code: 'PAYMENT_PROVIDER_NOT_CONFIGURED',
    });
  });
});

describe('webhook signature verification', () => {
  const signStripe = (secret, ts, body) => {
    const s = crypto.createHmac('sha256', secret).update(`${ts}.${body}`).digest('hex');
    return `t=${ts},v1=${s}`;
  };

  test('Stripe signature accepts valid and rejects tampered or stale', () => {
    const secret = 'whsec_test_value';
    const rawBody = Buffer.from(JSON.stringify({ event: 'checkout.session.completed' }));
    const t = Math.floor(Date.now() / 1000);
    expect(paymentGateway.verifyStripeSignature({
      rawBody,
      header: signStripe(secret, t, rawBody.toString('utf8')),
      secret,
    })).toBe(true);
    expect(paymentGateway.verifyStripeSignature({
      rawBody: Buffer.from('{"event":"tap"}'),
      header: signStripe(secret, t, rawBody.toString('utf8')),
      secret,
    })).toBe(false);
    expect(paymentGateway.verifyStripeSignature({
      rawBody,
      header: signStripe(secret, t - 3600, rawBody.toString('utf8')),
      secret,
    })).toBe(false);
  });

  test('SBP signature accepts valid HMAC and rejects wrong', () => {
    const secret = 'sbp-test-secret';
    const rawBody = Buffer.from('{"event":"payment.succeeded"}');
    const good = crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
    expect(paymentGateway.verifySbpSignature({ rawBody, signature: good, secret })).toBe(true);
    expect(paymentGateway.verifySbpSignature({ rawBody, signature: `sha256=${good}`, secret })).toBe(true);
    expect(paymentGateway.verifySbpSignature({ rawBody, signature: 'deadbeef', secret })).toBe(false);
  });
});

describe('PaymentGatewayController.checkout', () => {
  function baseReq(bodyOverrides = {}) {
    return {
      user: { id: 'user-1', role: 'patient' },
      body: {
        provider: 'stripe',
        amount: 100,
        currency: 'RUB',
        description: 'Тест',
        successUrl: 'https://app.test/ok',
        ...bodyOverrides,
      },
    };
  }

  test('rejects unconfigured provider with 503', async () => {
    const { nextError } = await callController(PaymentGatewayController.checkout, baseReq());
    expect(nextError).toMatchObject({ status: 503, code: 'PAYMENT_PROVIDER_NOT_CONFIGURED' });
  });

  test('rejects invalid amount with 400', async () => {
    setEnv(ENV.ykShop, 'shop-1');
    setEnv(ENV.ykSecret, 'test-yk-secret');
    const { nextError } = await callController(
      PaymentGatewayController.checkout,
      baseReq({ provider: 'yookassa', amount: -5 })
    );
    expect(nextError).toMatchObject({ status: 400, code: 'VALIDATION_ERROR' });
  });

  test('creates pending transaction and returns confirmation url', async () => {
    setEnv(ENV.stripeKey, 'test-stripe-token');
    setEnv(ENV.stripeUrl, baseUrl);
    const transaction = {
      id: 'tx-1',
      providerTransactionId: null,
      update: jest.fn(async function update(values) { Object.assign(this, values); }),
    };
    models.Transaction.create.mockResolvedValue(transaction);
    const { res, nextError } = await callController(PaymentGatewayController.checkout, baseReq());
    expect(nextError).toBeNull();
    expect(res.statusCode).toBe(201);
    expect(models.Transaction.create).toHaveBeenCalledWith(expect.objectContaining({
      userId: 'user-1',
      amount: 100,
      paymentMethod: 'stripe',
      provider: 'stripe',
      status: 'pending',
    }));
    expect(transaction.update).toHaveBeenCalledWith({ providerTransactionId: 'cs_test_1' });
    expect(res.body.data).toMatchObject({
      transactionId: 'tx-1',
      provider: 'stripe',
      confirmationUrl: 'https://checkout.stripe.test/1',
      status: 'pending',
    });
  });
});

describe('WebhookController applies provider events', () => {
  test('Stripe checkout.session.completed completes matching pending transaction', async () => {
    const transaction = { status: 'pending', update: jest.fn() };
    models.Transaction.findOne.mockResolvedValue(transaction);
    const outcome = await WebhookController.handleStripeWebhook({
      event: 'checkout.session.completed',
      data: { object: { id: 'cs_test_1' } },
    });
    expect(outcome).toEqual({ applied: true });
    expect(models.Transaction.findOne).toHaveBeenCalledWith({ where: { providerTransactionId: 'cs_test_1' } });
    expect(transaction.update).toHaveBeenCalledWith({ status: 'completed', provider: 'stripe' });
  });

  test('unknown payment is reported as not applied', async () => {
    models.Transaction.findOne.mockResolvedValue(null);
    const outcome = await WebhookController.handleStripeWebhook({
      event: 'checkout.session.completed',
      data: { object: { id: 'cs_missing' } },
    });
    expect(outcome).toEqual({ applied: false });
  });

  test('late failure does not downgrade a completed payment', async () => {
    const transaction = { status: 'completed', update: jest.fn() };
    models.Transaction.findOne.mockResolvedValue(transaction);
    const outcome = await WebhookController.handleSbpWebhook({ event: 'payment.failed', qrId: 'sbp-qr-1' });
    expect(outcome).toEqual({ applied: true, ignored: true });
    expect(transaction.update).not.toHaveBeenCalled();
  });

  test('YooKassa payment.succeeded completes pending transaction', async () => {
    const transaction = { status: 'pending', update: jest.fn() };
    models.Transaction.findOne.mockResolvedValue(transaction);
    const outcome = await WebhookController.handleYooMoneyWebhook({
      event: 'payment.succeeded',
      object: { id: 'yk-pay-1' },
    });
    expect(outcome).toEqual({ applied: true });
    expect(transaction.update).toHaveBeenCalledWith({ status: 'completed', provider: 'yookassa' });
  });
});
