'use strict';

const relayService = require('../services/relayService');
const messageStatusService = require('../services/messageStatusService');
const models = require('../models');
const logger = require('../utils/logger');

/**
 * Ephemeral relay endpoints.
 *
 * A client calls the ack endpoint only after it verified the payload and saved
 * it locally; the relay then drops its copy once every addressed device has
 * acknowledged (or after 72 hours).
 */
class RelayController {
  static async ackMessage(req, res, next) {
    try {
      const { id } = req.params;
      const deviceKeyId = req.body && req.body.deviceKeyId ? String(req.body.deviceKeyId) : '';

      // chatId нужен для рассылки статусов, но сам ack может удалить строку
      // сообщения, поэтому чат запоминается до подтверждения.
      const message = await models.Message.findByPk(id, { attributes: ['id', 'chatId'] });
      const chatId = message ? String(message.chatId) : null;

      const result = await relayService.ackMessageDelivery({
        messageId: id,
        userId: req.user.id,
        deviceKeyId,
      });

      // Подтверждение доставки меняет статус у отправителя, поэтому статусы
      // пересчитываются и уходят по сокету; провал рассылки не отменяет ack.
      const io = req.app.get('io');
      if (io && chatId) {
        messageStatusService
          .broadcastStatuses({ chatId, messageIds: [id], io })
          .catch((statusError) => {
            logger.warn('messageStatus broadcast failed: ' + statusError.message);
          });
      }

      res.json(result);
    } catch (error) {
      next(error);
    }
  }

  static async ackFile(req, res, next) {
    try {
      const { id } = req.params;
      const deviceKeyId = req.body && req.body.deviceKeyId ? String(req.body.deviceKeyId) : '';
      const result = await relayService.ackFileDelivery({
        fileId: id,
        userId: req.user.id,
        deviceKeyId,
      });
      res.json(result);
    } catch (error) {
      next(error);
    }
  }

  /**
   * Admin/cron trigger for the TTL sweeper. The server also runs it on an
   * interval (see src/index.js), so this endpoint is for operators and tests.
   */
  static async sweep(req, res, next) {
    try {
      const summary = await relayService.sweepExpired();
      res.json(summary);
    } catch (error) {
      next(error);
    }
  }
}

module.exports = RelayController;
