/**
 * Webhook Controller
 * Handles incoming webhooks from external services
 */

const crypto = require('crypto');
const logger = require('../utils/logger');
const models = require('../models');
const { AppError } = require('../middleware/errorHandler');
const { isProductionLike } = require('../utils/runtimeEnvironment');
const paymentGateway = require('../services/paymentGateway');

const SIGNATURE_HEADERS = ['x-signature', 'x-yookassa-signature'];

// Providers whose payment webhooks this endpoint accepts.
const PAYMENT_PROVIDERS = new Set(['yoomoney', 'yookassa', 'tinkoff', 'stripe', 'sbp']);

const isPlainObject = (value) =>
  !!value && typeof value === 'object' && !Array.isArray(value);

/**
 * Constant-time comparison of two hex digests. Comparing with === leaks the
 * position of the first wrong byte and is the classic signature-forgery helper.
 */
function timingSafeHexEqual(received, expected) {
  if (typeof received !== 'string' || typeof expected !== 'string') return false;

  const strip = (value) => value.trim().toLowerCase().replace(/^sha256=/, '');
  const left = Buffer.from(strip(received), 'utf8');
  const right = Buffer.from(strip(expected), 'utf8');

  if (left.length === 0 || left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}

/**
 * Tinkoff signs a webhook with a SHA-256 over the sorted values of the payload
 * plus the password (https://www.tinkoff.ru/kassa/develop/api/payments/).
 */
function tinkoffToken(payload, secret) {
  const values = Object.keys(payload)
    .filter((key) => key !== 'Token' && key !== 'Receipt')
    .filter((key) => {
      const value = payload[key];
      return value !== null && value !== undefined && value !== '';
    })
    .filter((key) => typeof payload[key] !== 'object')
    .sort()
    .map((key) => String(payload[key]));

  values.push(String(secret));

  return crypto.createHash('sha256').update(values.join(''), 'utf8').digest('hex');
}

class WebhookController {
  /**
   * Handle payment webhook.
   *
   * The raw request bytes are kept by the verify hook on express.json (see
   * src/index.js), so the signature is checked against the exact bytes the
   * provider signed before anything is acted upon. Without a configured secret
   * the endpoint refuses the event instead of applying it unauthenticated, and
   * an event whose handler cannot apply it is not acknowledged with 200.
   */
  static async handlePaymentWebhook(req, res, next) {
    try {
      const provider = String(req.headers['x-provider'] || '').toLowerCase();

      if (!provider) {
        // Without a provider there is no adapter to verify the event against, so
        // it is refused as not configured rather than guessed at.
        return next(
          new AppError('Payment webhook is not configured', 503, 'WEBHOOK_NOT_CONFIGURED')
        );
      }

      if (!PAYMENT_PROVIDERS.has(provider)) {
        return res.status(400).json({
          success: false,
          code: 'UNKNOWN_PROVIDER',
          message: 'Unknown payment provider',
        });
      }

      const secret =
        process.env[`${provider.toUpperCase()}_WEBHOOK_SECRET`] ||
        process.env.PAYMENT_WEBHOOK_SECRET;

      if (!secret) {
        logger.error('Payment webhook refused: no signing secret configured', { provider });
        return next(
          new AppError('Payment webhook is not configured', 503, 'WEBHOOK_NOT_CONFIGURED')
        );
      }

      const rawBody = Buffer.isBuffer(req.rawBody)
        ? req.rawBody
        : Buffer.isBuffer(req.body)
          ? req.body
          : null;
      if (!rawBody || rawBody.length === 0) {
        return res.status(415).json({
          success: false,
          code: 'RAW_BODY_REQUIRED',
          message: 'Signature verification requires the raw JSON body',
        });
      }

      let payload;
      try {
        payload = JSON.parse(rawBody.toString('utf8'));
      } catch (parseError) {
        return res.status(400).json({
          success: false,
          code: 'INVALID_PAYLOAD',
          message: 'Malformed JSON payload',
        });
      }

      if (!isPlainObject(payload)) {
        return res.status(400).json({
          success: false,
          code: 'INVALID_PAYLOAD',
          message: 'Payload must be a JSON object',
        });
      }

      const signatureValid = WebhookController.verifySignature({
        provider,
        payload,
        rawBody,
        secret,
        headers: req.headers,
      });

      if (!signatureValid) {
        logger.warn('Payment webhook rejected: invalid signature', { provider });
        return res.status(401).json({
          success: false,
          code: 'INVALID_SIGNATURE',
          message: 'Invalid signature',
        });
      }

      const event = provider === 'tinkoff' ? payload.Event : payload.event;
      const handlers = {
        tinkoff: WebhookController.handleTinkoffWebhook,
        stripe: WebhookController.handleStripeWebhook,
        sbp: WebhookController.handleSbpWebhook,
      };
      const handler = handlers[provider] || WebhookController.handleYooMoneyWebhook;

      const outcome = await handler.call(WebhookController, payload);

      // Never log the payload: it carries payer and order details.
      logger.info('Payment webhook received', { provider, event, applied: outcome.applied });

      if (!outcome.applied) {
        // The event is authentic but nothing could apply it, so the provider has
        // to retry: acknowledging it with 200 would silently drop a payment.
        return res.status(503).json({
          success: false,
          code: 'EVENT_NOT_APPLIED',
          message: 'Event accepted but not applied',
          ignored: outcome.ignored === true,
        });
      }

      res.status(200).json({
        success: true,
        status: outcome.ignored ? 'ignored' : 'applied',
        ignored: outcome.ignored === true,
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * Handle YooMoney / YooKassa webhook
   * @returns {Promise<{applied: boolean, ignored?: boolean}>}
   */
  static async handleYooMoneyWebhook(payload) {
    const event = payload.event;
    const paymentId = payload.object && payload.object.id;

    switch (event) {
      case 'payment.succeeded': {
        const outcome = await WebhookController.applyPaymentOutcome({
          provider: 'yookassa',
          providerTransactionId: paymentId,
          status: 'completed',
          paidAmount:
            payload.object && payload.object.amount ? payload.object.amount.value : undefined,
          paidCurrency:
            payload.object && payload.object.amount ? payload.object.amount.currency : undefined,
        });
        if (!outcome.applied) {
          logger.warn('YooKassa payment has no matching local transaction', { event });
        }
        return outcome;
      }
      case 'payment.canceled':
      case 'payment.cancelled': {
        const outcome = await WebhookController.applyPaymentOutcome({
          provider: 'yookassa',
          providerTransactionId: paymentId,
          status: 'failed',
        });
        if (!outcome.applied) {
          logger.warn('YooKassa cancellation has no matching local transaction', { event });
        }
        return outcome;
      }
      case 'payment.waiting_for_capture':
      case 'refund.succeeded': {
        logger.warn('YooKassa event cannot be applied yet', { event, paymentId });
        return { applied: false };
      }
      default:
        return { applied: true, ignored: true };
    }
  }

  static async applyPaymentOutcome({
    provider,
    providerTransactionId,
    status,
    paidAmount,
    paidMinor,
    paidCurrency,
  }) {
    if (!providerTransactionId || !models || !models.Transaction) {
      return { applied: false };
    }
    const transaction = await models.Transaction.findOne({
      where: { providerTransactionId: String(providerTransactionId) },
    });
    if (!transaction) return { applied: false };
    if (transaction.status === status) return { applied: true, ignored: true };
    if (transaction.status !== 'pending') {
      return { applied: true, ignored: true };
    }

    // The provider event must describe the same amount and currency as the
    // local pending transaction; a mismatch is refused and logged (no payload
    // data or secrets are logged).
    if (paidCurrency && transaction.currency &&
        String(paidCurrency).toUpperCase() !== String(transaction.currency).toUpperCase()) {
      logger.error('Payment event currency mismatch', { provider, providerTransactionId });
      return { applied: false, mismatch: true };
    }
    if (paidAmount !== undefined && paidAmount !== null && transaction.amount != null) {
      const expected = Number(transaction.amount);
      const received = Number(paidAmount);
      if (!Number.isFinite(received) || Math.abs(expected - received) > 0.009) {
        logger.error('Payment event amount mismatch', { provider, providerTransactionId });
        return { applied: false, mismatch: true };
      }
    }
    if (paidMinor !== undefined && paidMinor !== null && transaction.amount != null) {
      const { minorUnits } = require('../services/paymentGateway');
      const expectedMinor = minorUnits(Number(transaction.amount), transaction.currency || 'RUB');
      if (!Number.isFinite(Number(paidMinor)) || Number(paidMinor) !== expectedMinor) {
        logger.error('Payment event amount mismatch', { provider, providerTransactionId });
        return { applied: false, mismatch: true };
      }
    }

    // Conditional update: a cancellation racing this webhook cannot be
    // overwritten because only a still-pending row transitions.
    if (typeof models.Transaction.update === 'function') {
      const [updated] = await models.Transaction.update(
        { status, provider },
        { where: { id: transaction.id, status: 'pending' } }
      );
      if (updated === 0) return { applied: true, ignored: true };
      return { applied: true };
    }
    await transaction.update({ status, provider });
    return { applied: true };
  }

  static async handleStripeWebhook(payload) {
    const event = payload.event;
    const sessionId = payload.data && payload.data.object && payload.data.object.id;

    switch (event) {
      case 'checkout.session.completed': {
        const outcome = await WebhookController.applyPaymentOutcome({
          provider: 'stripe',
          providerTransactionId: sessionId,
          status: 'completed',
          paidMinor:
            payload.data && payload.data.object ? payload.data.object.amount_total : undefined,
          paidCurrency:
            payload.data && payload.data.object ? payload.data.object.currency : undefined,
        });
        if (!outcome.applied) {
          logger.warn('Stripe session has no matching local transaction', { event });
        }
        return outcome;
      }
      case 'checkout.session.expired':
      case 'checkout.session.async_payment_failed': {
        const outcome = await WebhookController.applyPaymentOutcome({
          provider: 'stripe',
          providerTransactionId: sessionId,
          status: 'failed',
        });
        if (!outcome.applied) {
          logger.warn('Stripe failure event has no matching local transaction', { event });
        }
        return outcome;
      }
      default:
        return { applied: true, ignored: true };
    }
  }

  static async handleSbpWebhook(payload) {
    const event = payload.event;
    const qrId = payload.qrId || payload.paymentId || payload.id ||
      (payload.object && payload.object.id);

    switch (event) {
      case 'payment.succeeded':
      case 'qr.paid': {
        const outcome = await WebhookController.applyPaymentOutcome({
          provider: 'sbp',
          providerTransactionId: qrId,
          status: 'completed',
          paidMinor: payload.amount !== undefined ? payload.amount : undefined,
          paidCurrency: payload.currency,
        });
        if (!outcome.applied) {
          logger.warn('SBP payment has no matching local transaction', { event });
        }
        return outcome;
      }
      case 'payment.failed':
      case 'qr.expired': {
        const outcome = await WebhookController.applyPaymentOutcome({
          provider: 'sbp',
          providerTransactionId: qrId,
          status: 'failed',
        });
        if (!outcome.applied) {
          logger.warn('SBP failure event has no matching local transaction', { event });
        }
        return outcome;
      }
      default:
        return { applied: true, ignored: true };
    }
  }

  /**
   * Handle Tinkoff webhook
   * @returns {Promise<{applied: boolean, ignored?: boolean}>}
   */
  static async handleTinkoffWebhook(payload) {
    const event = payload.Event;

    switch (event) {
      case 'OrderStatus':
      case 'Payment': {
        logger.warn('Tinkoff event cannot be applied: no order integration', {
          event,
          orderId: payload.Order && payload.Order.Id,
          paymentId: payload.Payment && payload.Payment.Id,
        });
        return { applied: false };
      }
      default:
        return { applied: true, ignored: true };
    }
  }

  /**
   * Handle SMS webhook
   */
  static async handleSMSWebhook(req, res, next) {
    // No SMS provider adapter exists yet, so acknowledging a delivery event
    // would report a state change the platform cannot verify.
    logger.warn('SMS webhook refused: no provider adapter configured');
    return next(new AppError('SMS webhook is not configured.', 503, 'WEBHOOK_NOT_CONFIGURED'));
  }

  /**
   * Handle email webhook
   */
  static async handleEmailWebhook(req, res, next) {
    logger.warn('Email webhook refused: no provider adapter configured');
    return next(new AppError('Email webhook is not configured.', 503, 'WEBHOOK_NOT_CONFIGURED'));
  }

  /**
   * Handle backup webhook
   */
  static async handleBackupWebhook(req, res, next) {
    logger.warn('Backup webhook refused: no provider adapter configured');
    return next(new AppError('Backup webhook is not configured.', 503, 'WEBHOOK_NOT_CONFIGURED'));
  }

  /**
   * Handle test webhook
   */
  static async handleTestWebhook(req, res, next) {
    try {
      if (isProductionLike()) {
        // An unauthenticated echo endpoint is a probe of everything that reads
        // the webhook, so it stays off wherever real events can arrive.
        return next(new AppError('Test webhook is disabled in production.', 404, 'NOT_FOUND'));
      }

      logger.info('Test webhook received');

      // The request body is not echoed back: reflecting arbitrary input from an
      // unauthenticated endpoint turns it into a probe of anything that reads it.
      res.status(200).json({
        success: true,
        message: 'Test webhook processed',
        timestamp: new Date().toISOString(),
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * Verify a webhook signature.
   *
   * Called with one options object by the payment handler, and with the
   * positional (payload, signature, secret) form by callers that already hold a
   * detached signature; both compare in constant time.
   *
   * @param {Object|Object} optionsOrPayload - options object, or the payload
   * @param {string} [signature] - hex HMAC-SHA256 of the JSON payload
   * @param {string} [positionalSecret] - provider signing secret
   * @returns {boolean} - is the signature valid
   */
  static verifySignature(optionsOrPayload, signature, positionalSecret) {
    try {
      if (typeof signature !== 'undefined' || typeof positionalSecret !== 'undefined') {
        if (!positionalSecret || typeof signature !== 'string') return false;

        const body = JSON.stringify(optionsOrPayload);
        const expected = crypto.createHmac('sha256', positionalSecret).update(body).digest('hex');
        return timingSafeHexEqual(signature, expected);
      }

      const { provider, payload, rawBody, secret, headers = {} } = optionsOrPayload;

      if (!secret || !rawBody || Buffer.isBuffer(rawBody) === false) return false;

      if (provider === 'tinkoff') {
        return timingSafeHexEqual(payload.Token, tinkoffToken(payload, secret));
      }

      if (provider === 'stripe') {
        return paymentGateway.verifyStripeSignature({
          rawBody,
          header: headers['stripe-signature'],
          secret,
        });
      }

      if (provider === 'sbp') {
        return paymentGateway.verifySbpSignature({
          rawBody,
          signature: headers['x-sbp-signature'],
          secret,
        });
      }

      const received = SIGNATURE_HEADERS.map((name) => headers[name]).find(
        (value) => typeof value === 'string' && value.length > 0
      );

      if (!received) return false;

      const expected = crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
      return timingSafeHexEqual(received, expected);
    } catch (error) {
      logger.error('Webhook signature verification failed', { error: error.message });
      return false;
    }
  }
}

module.exports = WebhookController;
