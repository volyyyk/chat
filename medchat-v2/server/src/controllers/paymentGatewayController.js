'use strict';

/**
 * Payment gateway checkout controller: lists configured providers and opens
 * a hosted checkout (YooKassa redirect, Stripe Checkout, SBP QR). Every
 * checkout creates a pending Transaction linked to the provider payment id;
 * the provider webhook flips it to completed.
 */

const models = require('../models');
const { AppError } = require('../middleware/errorHandler');
const paymentGateway = require('../services/paymentGateway');

const PAYMENT_METHOD = {
  yookassa: 'yoo_money',
  stripe: 'stripe',
  sbp: 'bank_transfer',
};

class PaymentGatewayController {
  static async providers(req, res, next) {
    try {
      res.json({ success: true, data: paymentGateway.providersStatus() });
    } catch (error) {
      next(error);
    }
  }

  static async checkout(req, res, next) {
    try {
      const body = req.body || {};
      const provider = String(body.provider || '').toLowerCase();
      if (!paymentGateway.PROVIDERS.includes(provider)) {
        throw new AppError('Неизвестный платёжный провайдер', 400, 'VALIDATION_ERROR');
      }
      if (!paymentGateway.isProviderConfigured(provider)) {
        throw new AppError('Платёжный провайдер не настроен', 503, 'PAYMENT_PROVIDER_NOT_CONFIGURED');
      }
      const amount = Number(body.amount);
      if (!Number.isFinite(amount) || amount <= 0 || amount > 1000000) {
        throw new AppError('Некорректная сумма платежа', 400, 'VALIDATION_ERROR');
      }
      const currency = String(body.currency || 'RUB').toUpperCase().slice(0, 3);
      const description = body.description ? String(body.description).slice(0, 200) : 'Оплата Loomed';

      const transaction = await models.Transaction.create({
        userId: req.user.id,
        type: body.type || 'deposit',
        amount,
        currency,
        paymentMethod: PAYMENT_METHOD[provider],
        provider,
        status: 'pending',
        description,
        appointmentId: body.appointmentId || null,
        chatId: body.chatId || null,
        createdBy: req.user.id,
      });

      let result;
      const options = { metadata: { transactionId: transaction.id } };
      if (provider === 'yookassa') {
        result = await paymentGateway.createYookassaPayment({
          amount,
          currency,
          description,
          returnUrl: body.returnUrl || body.successUrl,
          ...options,
        });
      } else if (provider === 'stripe') {
        result = await paymentGateway.createStripeCheckoutSession({
          amount,
          currency,
          description,
          successUrl: body.successUrl || body.returnUrl,
          cancelUrl: body.cancelUrl,
          ...options,
        });
      } else {
        result = await paymentGateway.createSbpQrPayment({ amount, currency, description, ...options });
      }

      if (result.providerTransactionId) {
        await transaction.update({ providerTransactionId: String(result.providerTransactionId) });
      }

      res.status(201).json({
        success: true,
        data: {
          transactionId: transaction.id,
          provider,
          confirmationUrl: result.confirmationUrl,
          providerTransactionId: result.providerTransactionId || null,
          status: 'pending',
        },
      });
    } catch (error) {
      next(error);
    }
  }
}

module.exports = PaymentGatewayController;
