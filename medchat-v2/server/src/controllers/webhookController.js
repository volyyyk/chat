/**
 * Webhook Controller
 * Handles incoming webhooks from external services
 */

const crypto = require('crypto');
const { AppError } = require('../middleware/errorHandler');
const { isProductionLike } = require('../utils/runtimeEnvironment');

class WebhookController {
  /**
   * Fail closed until a provider-specific adapter validates the signature and
   * processes the event idempotently. No payment provider is integrated yet.
   */
  static async handlePaymentWebhook(req, res, next) {
    next(new AppError(
      'Payment webhooks are disabled until provider signature verification and event processing are configured.',
      503,
      'WEBHOOK_NOT_CONFIGURED'
    ));
  }

  /**
   * Handle YooMoney webhook
   */
  static async handleYooMoneyWebhook(payload) {
    try {
      // Extract event type
      const event = payload.event;

      switch (event) {
        case 'payment.succeeded':
          // Handle successful payment
          const payment = payload.object;
          console.log('YooMoney payment succeeded:', payment.id);
          // Update transaction status
          // const transaction = await models.Transaction.findOne({ where: { referenceId: payment.id } });
          // if (transaction) {
          //   await transaction.update({ status: 'completed' });
          // }
          break;

        case 'payment.waiting_for_capture':
          console.log('YooMoney payment waiting for capture:', payload.object.id);
          break;

        case 'payment.cancelled':
          console.log('YooMoney payment cancelled:', payload.object.id);
          break;

        case 'refund.succeeded':
          console.log('YooMoney refund succeeded:', payload.object.id);
          break;

        default:
          console.log('Unknown YooMoney event:', event);
      }
    } catch (error) {
      console.error('Error handling YooMoney webhook:', error);
    }
  }

  /**
   * Handle Tinkoff webhook
   */
  static async handleTinkoffWebhook(payload) {
    try {
      // Extract event type
      const event = payload.Event;

      switch (event) {
        case 'OrderStatus':
          const order = payload.Order;
          console.log('Tinkoff order status:', order.Status);
          // Update transaction based on order status
          break;

        case 'Payment':
          const payment = payload.Payment;
          console.log('Tinkoff payment:', payment.Status);
          break;

        default:
          console.log('Unknown Tinkoff event:', event);
      }
    } catch (error) {
      console.error('Error handling Tinkoff webhook:', error);
    }
  }

  /**
   * SMS delivery callbacks are disabled until an authenticated provider
   * adapter and delivery-state persistence are implemented.
   */
  static async handleSMSWebhook(req, res, next) {
    next(new AppError('SMS webhook integration is not configured.', 503, 'WEBHOOK_NOT_CONFIGURED'));
  }

  /**
   * Email delivery callbacks are disabled until an authenticated provider
   * adapter and delivery-state persistence are implemented.
   */
  static async handleEmailWebhook(req, res, next) {
    next(new AppError('Email webhook integration is not configured.', 503, 'WEBHOOK_NOT_CONFIGURED'));
  }

  /**
   * Backup callbacks are disabled until an authenticated provider adapter
   * and signed event processing are implemented.
   */
  static async handleBackupWebhook(req, res, next) {
    next(new AppError('Backup webhook integration is not configured.', 503, 'WEBHOOK_NOT_CONFIGURED'));
  }

  /**
   * Handle test webhook
   */
  static async handleTestWebhook(req, res, next) {
    if (isProductionLike()) {
      return next(new AppError('Test webhook is disabled in production.', 404, 'NOT_FOUND'));
    }

    const payload = req.body;
    res.status(200).json({
      success: true,
      message: 'Test webhook processed',
      received: payload,
      timestamp: new Date().toISOString(),
    });
  }

  /**
   * Verify webhook signature
   * @param {Object} payload - Webhook payload
   * @param {string} signature - Signature from header
   * @param {string} secret - Webhook secret
   * @returns {boolean} - Is valid
   */
  static verifySignature(payload, signature, secret) {
    try {
      // For YooMoney
      if (signature && secret) {
        const expectedSignature = crypto
          .createHmac('sha256', secret)
          .update(JSON.stringify(payload))
          .digest();
        const providedSignature = Buffer.from(String(signature), 'hex');
        return providedSignature.length === expectedSignature.length
          && crypto.timingSafeEqual(providedSignature, expectedSignature);
      }
      return false;
    } catch (error) {
      console.error('Error verifying signature:', error);
      return false;
    }
  }
}

module.exports = WebhookController;
