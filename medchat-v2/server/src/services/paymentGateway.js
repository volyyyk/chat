'use strict';

/**
 * Payment gateway adapters: YooKassa (cards + SBP), Stripe Checkout and a
 * generic SBP QR provider. Credentials come only from environment variables;
 * `providersStatus` exposes which providers are configured without leaking
 * any values. Webhook signatures are verified in constant time.
 */

const crypto = require('crypto');
const { AppError } = require('../middleware/errorHandler');

const PROVIDERS = ['yookassa', 'stripe', 'sbp'];

function env(name) {
  const value = process.env[name];
  return typeof value === 'string' && value.trim() ? value.trim() : '';
}

function isProviderConfigured(provider) {
  if (provider === 'yookassa') return !!(env('YOOKASSA_SHOP_ID') && env('YOOKASSA_SECRET_KEY'));
  if (provider === 'stripe') return !!env('STRIPE_SECRET_KEY');
  if (provider === 'sbp') return !!(env('SBP_API_URL') && env('SBP_API_KEY') && env('SBP_MERCHANT_ID'));
  return false;
}

function providersStatus() {
  return PROVIDERS.map((id) => ({
    id,
    configured: isProviderConfigured(id),
    webhookConfigured: id === 'stripe'
      ? !!env('STRIPE_WEBHOOK_SECRET')
      : id === 'sbp'
        ? !!env('SBP_WEBHOOK_SECRET')
        : !!env('YOOKASSA_WEBHOOK_SECRET') || !!env('PAYMENT_WEBHOOK_SECRET'),
  }));
}

function minorUnits(amount, currency = 'RUB') {
  const numeric = Number(amount);
  if (!Number.isFinite(numeric) || numeric <= 0) {
    throw new AppError('Сумма должна быть больше нуля', 400, 'VALIDATION_ERROR');
  }
  const zeroDecimal = new Set(['JPY', 'KRW', 'VND', 'CLP']);
  const factor = zeroDecimal.has(String(currency).toUpperCase()) ? 1 : 100;
  return Math.round(numeric * factor);
}

async function postJson(url, body, headers, fetchImpl = fetch) {
  let response;
  try {
    response = await fetchImpl(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });
  } catch (error) {
    throw new AppError('Платёжный провайдер недоступен', 502, 'PAYMENT_PROVIDER_UNAVAILABLE', {
      message: error.message,
    });
  }
  const text = await response.text();
  let json = {};
  try {
    json = text ? JSON.parse(text) : {};
  } catch (error) {
    json = {};
  }
  if (!response.ok) {
    throw new AppError('Платёжный провайдер отклонил запрос', 502, 'PAYMENT_PROVIDER_FAILED', {
      status: response.status,
      providerMessage: json.description || json.error?.message || json.message || null,
    });
  }
  return json;
}

async function createYookassaPayment({ amount, currency = 'RUB', description, returnUrl, metadata }, options = {}) {
  const shopId = env('YOOKASSA_SHOP_ID');
  const secretKey = env('YOOKASSA_SECRET_KEY');
  if (!shopId || !secretKey) {
    throw new AppError('ЮKassa не настроена', 503, 'PAYMENT_PROVIDER_NOT_CONFIGURED');
  }
  const baseUrl = env('YOOKASSA_API_URL') || 'https://api.yookassa.ru/v3';
  const body = {
    amount: { value: Number(amount).toFixed(2), currency: String(currency).toUpperCase() },
    capture: true,
    confirmation: { type: 'redirect', return_url: returnUrl },
    description: description || 'Оплата Loomed',
    metadata: metadata || {},
  };
  const idempotenceKey = options.idempotenceKey || crypto.randomUUID();
  const json = await postJson(
    `${baseUrl}/payments`,
    body,
    {
      Authorization: `Basic ${Buffer.from(`${shopId}:${secretKey}`).toString('base64')}`,
      'Idempotence-Key': idempotenceKey,
    },
    options.fetchImpl
  );
  return {
    provider: 'yookassa',
    providerTransactionId: json.id,
    confirmationUrl: json.confirmation?.confirmation_url || null,
    status: json.status || null,
  };
}

async function createStripeCheckoutSession({ amount, currency = 'RUB', description, successUrl, cancelUrl, metadata }, options = {}) {
  const secretKey = env('STRIPE_SECRET_KEY');
  if (!secretKey) {
    throw new AppError('Stripe не настроен', 503, 'PAYMENT_PROVIDER_NOT_CONFIGURED');
  }
  const baseUrl = env('STRIPE_API_URL') || 'https://api.stripe.com/v1';
  const params = new URLSearchParams();
  params.append('mode', 'payment');
  params.append('success_url', successUrl || 'https://example.invalid/payment/success');
  params.append('cancel_url', cancelUrl || 'https://example.invalid/payment/cancel');
  params.append('line_items[0][price_data][currency]', String(currency).toLowerCase());
  params.append('line_items[0][price_data][unit_amount]', String(minorUnits(amount, currency)));
  params.append('line_items[0][price_data][product_data][name]', (description || 'Оплата Loomed').slice(0, 120));
  params.append('line_items[0][quantity]', '1');
  if (metadata && metadata.transactionId) {
    params.append('client_reference_id', String(metadata.transactionId));
  }
  let response;
  try {
    response = await (options.fetchImpl || fetch)(`${baseUrl}/checkout/sessions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${secretKey}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: params.toString(),
    });
  } catch (error) {
    throw new AppError('Платёжный провайдер недоступен', 502, 'PAYMENT_PROVIDER_UNAVAILABLE', {
      message: error.message,
    });
  }
  const json = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new AppError('Платёжный провайдер отклонил запрос', 502, 'PAYMENT_PROVIDER_FAILED', {
      status: response.status,
      providerMessage: json.error?.message || null,
    });
  }
  return {
    provider: 'stripe',
    providerTransactionId: json.id,
    confirmationUrl: json.url || null,
    status: json.status || null,
  };
}

async function createSbpQrPayment({ amount, currency = 'RUB', description, metadata }, options = {}) {
  const apiUrl = env('SBP_API_URL');
  const apiKey = env('SBP_API_KEY');
  const merchantId = env('SBP_MERCHANT_ID');
  if (!apiUrl || !apiKey || !merchantId) {
    throw new AppError('СБП не настроена', 503, 'PAYMENT_PROVIDER_NOT_CONFIGURED');
  }
  const body = {
    merchantId,
    amount: minorUnits(amount, currency),
    currency: String(currency).toUpperCase(),
    description: description || 'Оплата Loomed',
    metadata: metadata || {},
  };
  const json = await postJson(
    `${apiUrl.replace(/\/$/, '')}/qr`,
    body,
    { Authorization: `Bearer ${apiKey}` },
    options.fetchImpl
  );
  return {
    provider: 'sbp',
    providerTransactionId: json.qrId || json.id || json.paymentId,
    confirmationUrl: json.qrUrl || json.payUrl || json.confirmationUrl || null,
    status: json.status || null,
  };
}

function timingSafeHexEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const left = Buffer.from(a, 'utf8');
  const right = Buffer.from(b, 'utf8');
  if (left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}

/**
 * Stripe-Signature: `t=<unix>,v1=<hex>[,v1=<hex>...]`, HMAC-SHA256 of
 * `${t}.${rawBody}` with the endpoint secret.
 */
function verifyStripeSignature({ rawBody, header, secret, toleranceSeconds = 300, now = Date.now() }) {
  if (!rawBody || !header || !secret) return false;
  const parts = String(header).split(',').map((p) => p.trim());
  let timestamp = null;
  const signatures = [];
  for (const part of parts) {
    const [key, value] = part.split('=');
    if (key === 't') timestamp = value;
    if (key === 'v1' && value) signatures.push(value);
  }
  if (!timestamp || signatures.length === 0) return false;
  const ts = Number(timestamp);
  if (!Number.isFinite(ts)) return false;
  if (Math.abs(Math.floor(now / 1000) - ts) > toleranceSeconds) return false;
  const payload = Buffer.concat([Buffer.from(`${timestamp}.`, 'utf8'), Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(String(rawBody), 'utf8')]);
  const expected = crypto.createHmac('sha256', secret).update(payload).digest('hex');
  return signatures.some((sig) => timingSafeHexEqual(sig, expected));
}

function verifySbpSignature({ rawBody, signature, secret }) {
  if (!rawBody || !signature || !secret) return false;
  const received = String(signature).replace(/^sha256=/i, '').trim();
  const expected = crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
  return timingSafeHexEqual(received, expected);
}

module.exports = {
  PROVIDERS,
  isProviderConfigured,
  providersStatus,
  minorUnits,
  createYookassaPayment,
  createStripeCheckoutSession,
  createSbpQrPayment,
  verifyStripeSignature,
  verifySbpSignature,
  timingSafeHexEqual,
};
