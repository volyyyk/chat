'use strict';

const relayService = require('../services/relayService');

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
      const result = await relayService.ackMessageDelivery({
        messageId: id,
        userId: req.user.id,
        deviceKeyId,
      });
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
