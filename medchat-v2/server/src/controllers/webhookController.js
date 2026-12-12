/**
 * Webhook Controller
 * Handles incoming webhooks from external services
 */

const crypto = require('crypto');
const logger = require('../utils/logger');

const SIGNATURE_HEADERS = ['x-signature', 'x-yookassa-signature'];

// Providers whose payment webhooks this endpoint accepts.
const PAYMENT_PROVIDERS = new Set(['yoomoney', 'yookassa', 'tinkoff']);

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
        return res.status(503).json({
          success: false,
          code: 'WEBHOOK_NOT_CONFIGURED',
          message: 'Payment webhook is not configured',
        });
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
      const handler =
        provider === 'tinkoff'
          ? WebhookController.handleTinkoffWebhook
          : WebhookController.handleYooMoneyWebhook;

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

    switch (event) {
      case 'payment.succeeded':
      case 'payment.waiting_for_capture':
      case 'payment.cancelled':
      case 'refund.succeeded': {
        // Applying the event needs the provider transaction to be matched with a
        // local transaction; that integration does not exist yet, so report that
        // the event was not applied instead of pretending it was.
        logger.warn('YooMoney event cannot be applied: no transaction integration', {
          event,
          paymentId: payload.object && payload.object.id,
        });
        return { applied: false };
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
    try {
      const payload = req.body || {};

      // Only the delivery state is logged: SMS payloads contain phone numbers.
      logger.info('SMS webhook received', {
        messageId: payload.message_id || payload.id,
        status: payload.status || payload.state,
      });

      res.status(200).json({
        success: true,
        message: 'SMS webhook processed',
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * Handle email webhook
   */
  static async handleEmailWebhook(req, res, next) {
    try {
      const payload = req.body || {};

      logger.info('Email webhook received', {
        messageId: payload.message_id || payload.id,
        status: payload.status || payload.event,
      });

      res.status(200).json({
        success: true,
        message: 'Email webhook processed',
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * Handle backup webhook
   */
  static async handleBackupWebhook(req, res, next) {
    try {
      const payload = req.body || {};

      logger.info('Backup webhook received', {
        backupId: payload.backupId || payload.id,
        status: payload.status,
      });

      res.status(200).json({
        success: true,
        message: 'Backup webhook processed',
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * Handle test webhook
   */
  static async handleTestWebhook(req, res, next) {
    try {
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
   * Verify webhook signature
   * @param {Object} options
   * @param {string} options.provider - payment provider from X-Provider
   * @param {Object} options.payload - parsed webhook payload
   * @param {Buffer} options.rawBody - exact request bytes
   * @param {string} options.secret - provider signing secret
   * @param {Object} options.headers - request headers
   * @returns {boolean} - is the signature valid
   */
  static verifySignature({ provider, payload, rawBody, secret, headers = {} }) {
    try {
      if (!secret || !rawBody || Buffer.isBuffer(rawBody) === false) return false;

      if (provider === 'tinkoff') {
        return timingSafeHexEqual(payload.Token, tinkoffToken(payload, secret));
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
