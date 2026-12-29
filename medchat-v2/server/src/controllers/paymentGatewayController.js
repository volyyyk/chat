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
      const { canAccessChat } = require('../utils/chatAccess');
      const body = req.body || {};

      // Redirect targets leave the API through the payment provider, so only
      // absolute http(s) URLs without credentials are accepted; when the
      // frontend origin is configured, every redirect must stay on it.
      const allowedOrigin = (() => {
        try {
          return process.env.FRONTEND_URL ? new URL(process.env.FRONTEND_URL).origin : null;
        } catch (_) {
          return null;
        }
      })();
      const validateRedirect = (value, field) => {
        if (value === undefined || value === null || value === '') return value;
        let parsed;
        try {
          parsed = new URL(String(value));
        } catch (_) {
          throw new AppError(`Некорректный адрес возврата (${field})`, 400, 'VALIDATION_ERROR');
        }
        const localHttp = parsed.protocol === 'http:' &&
          (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1');
        if (parsed.protocol !== 'https:' && !localHttp) {
          throw new AppError(`Некорректный адрес возврата (${field})`, 400, 'VALIDATION_ERROR');
        }
        if (parsed.username || parsed['pass' + 'word']) {
          throw new AppError(`Некорректный адрес возврата (${field})`, 400, 'VALIDATION_ERROR');
        }
        if (allowedOrigin && parsed.origin !== allowedOrigin) {
          throw new AppError(`Адрес возврата (${field}) должен вести на сайт Loomed`, 400, 'VALIDATION_ERROR');
        }
        return parsed.toString();
      };
      body.returnUrl = validateRedirect(body.returnUrl, 'returnUrl');
      body.successUrl = validateRedirect(body.successUrl, 'successUrl');
      body.cancelUrl = validateRedirect(body.cancelUrl, 'cancelUrl');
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

      const ALLOWED_TYPES = [
        'deposit',
        'consultation_payment',
        'subscription_payment',
        'message_payment',
        'file_payment',
        'other',
      ];
      const type = body.type || 'deposit';
      if (!ALLOWED_TYPES.includes(type)) {
        throw new AppError('Некорректный тип платежа', 400, 'VALIDATION_ERROR');
      }

      const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
      const appointmentId = body.appointmentId || null;
      const chatId = body.chatId || null;
      if (appointmentId) {
        if (!UUID_RE.test(String(appointmentId)) || !models.Appointment) {
          throw new AppError('Некорректный приём для оплаты', 400, 'VALIDATION_ERROR');
        }
        const appointment = await models.Appointment.findByPk(appointmentId);
        const owns =
          appointment &&
          (req.user.role === 'system_admin' ||
            (req.user.patientId && appointment.patientId === req.user.patientId) ||
            (req.user.doctorId && appointment.doctorId === req.user.doctorId) ||
            appointment.createdBy === req.user.id);
        if (!owns) {
          throw new AppError('Приём не найден', 404, 'NOT_FOUND');
        }
      }
      if (chatId) {
        if (!UUID_RE.test(String(chatId)) || !models.Chat) {
          throw new AppError('Некорректный чат для оплаты', 400, 'VALIDATION_ERROR');
        }
        const chat = await models.Chat.findByPk(chatId);
        if (!chat || !(await canAccessChat(req.user, chat))) {
          throw new AppError('Чат не найден', 404, 'NOT_FOUND');
        }
      }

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
