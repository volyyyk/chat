'use strict';

const deletionCommandService = require('../services/deletionCommandService');
const { assertAllowed } = require('../regional/policyEngine');

/**
 * "Delete for both" endpoints. The requester gets the tombstone ids back at
 * once; delivery to offline devices happens when they poll or reconnect.
 */
class DeletionCommandController {
  static async create(req, res, next) {
    try {
      assertAllowed(req.user.jurisdiction, 'deletion_command_grace');
      const { id } = req.params;
      const signature = String(req.body.signature);
      const commandId = String(req.body.commandId);
      const initiatorDeviceKeyId = String(req.body.initiatorDeviceKeyId);
      const signedAt = String(req.body.signedAt);
      const result = await deletionCommandService.requestEverywhereDeletion({
        messageId: id,
        requesterId: req.user.id,
        signature,
        commandId,
        initiatorDeviceKeyId,
        signedAt,
      });

      // Push the tombstone to any device that is connected right now; offline
      // devices pick it up from the pending list on reconnect.
      const io = req.app.get('io');
      if (io) {
        for (const command of result.commands) {
          io.to('user:' + command.targetUserId).emit('messageDeletedEverywhere', {
            messageId: result.messageId,
            commandId: command.id,
          });
        }
      }

      res.status(201).json(result);
    } catch (error) {
      next(error);
    }
  }

  static async listPending(req, res, next) {
    try {
      const deviceKeyId = req.body && req.body.deviceKeyId ? String(req.body.deviceKeyId) : '';
      const commands = await deletionCommandService.listPendingDeletions({
        userId: req.user.id,
        deviceKeyId,
      });
      res.json({ commands });
    } catch (error) {
      next(error);
    }
  }

  static async ack(req, res, next) {
    try {
      const { id } = req.params;
      const deviceKeyId = req.body && req.body.deviceKeyId ? String(req.body.deviceKeyId) : '';
      const result = await deletionCommandService.ackDeletionCommand({
        commandId: id,
        userId: req.user.id,
        deviceKeyId,
      });
      res.json(result);
    } catch (error) {
      next(error);
    }
  }
}

module.exports = DeletionCommandController;
