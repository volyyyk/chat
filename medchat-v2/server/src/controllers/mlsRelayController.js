/**
 * MLS relay controller (RFC 9420).
 * Thin HTTP layer over mlsRelayService; auth and full-account checks are
 * mounted on the router.
 */

const mlsRelayService = require('../services/mlsRelayService');

function ioFor(req) {
  return req.app.get('io') || global.io || null;
}

class MlsRelayController {
  // POST /api/mls/key-packages
  static async publishKeyPackage(req, res) {
    const data = await mlsRelayService.publishKeyPackage({
      user: req.user,
      deviceId: req.body.deviceId,
      ciphersuite: req.body.ciphersuite,
      keyPackage: req.body.keyPackage,
      keyPackageRef: req.body.keyPackageRef,
    });
    res.status(201).json({ success: true, data });
  }

  // GET /api/mls/key-packages?chatId=...
  static async listKeyPackages(req, res) {
    const data = await mlsRelayService.listKeyPackagesForChat({
      user: req.user,
      chatId: req.query.chatId,
    });
    res.json({ success: true, data });
  }

  // POST /api/mls/key-packages/claim
  static async claimKeyPackage(req, res) {
    const data = await mlsRelayService.claimKeyPackage({
      user: req.user,
      deviceId: req.body.deviceId,
      targetUserId: req.body.targetUserId,
      targetDeviceId: req.body.targetDeviceId,
      ciphersuite: req.body.ciphersuite,
    });
    res.json({ success: true, data });
  }

  // POST /api/mls/groups
  static async createGroup(req, res) {
    const { group, members, created } = await mlsRelayService.createGroup({
      user: req.user,
      deviceId: req.body.deviceId,
      mlsGroupId: req.body.mlsGroupId,
      chatId: req.body.chatId,
      ciphersuite: req.body.ciphersuite,
      identity: req.body.identity,
    });
    res.status(created ? 201 : 200).json({
      success: true,
      data: {
        group: {
          mlsGroupId: group.mlsGroupId,
          chatId: group.chatId,
          ciphersuite: group.ciphersuite,
          epoch: Number(group.epoch),
          status: group.status,
        },
        members: members.map((m) => ({
          userId: m.userId,
          deviceId: m.deviceId,
          identity: m.identity,
          leafIndex: m.leafIndex,
          status: m.status,
          joinedEpoch: Number(m.joinedEpoch),
        })),
      },
    });
  }

  // GET /api/mls/groups/:mlsGroupId
  static async getGroup(req, res) {
    const { group, members } = await mlsRelayService.getGroup({
      user: req.user,
      mlsGroupId: req.params.mlsGroupId,
    });
    res.json({
      success: true,
      data: {
        group: {
          mlsGroupId: group.mlsGroupId,
          chatId: group.chatId,
          ciphersuite: group.ciphersuite,
          epoch: Number(group.epoch),
          status: group.status,
        },
        members: members.map((m) => ({
          userId: m.userId,
          deviceId: m.deviceId,
          identity: m.identity,
          leafIndex: m.leafIndex,
          status: m.status,
          joinedEpoch: Number(m.joinedEpoch),
        })),
      },
    });
  }

  // POST /api/mls/groups/:mlsGroupId/messages
  static async postMessage(req, res) {
    const data = await mlsRelayService.postMessage({
      user: req.user,
      deviceId: req.body.deviceId,
      mlsGroupId: req.params.mlsGroupId,
      messageType: req.body.messageType,
      epoch: req.body.epoch,
      ciphertext: req.body.ciphertext,
      addedDevices: req.body.addedDevices,
      removedIdentities: req.body.removedIdentities,
      io: ioFor(req),
    });
    res.status(201).json({ success: true, data });
  }

  // GET /api/mls/groups/:mlsGroupId/messages
  static async listMessages(req, res) {
    const data = await mlsRelayService.listMessages({
      user: req.user,
      deviceId: req.query.deviceId,
      mlsGroupId: req.params.mlsGroupId,
      sinceEpoch: req.query.sinceEpoch,
      limit: req.query.limit,
    });
    res.json({ success: true, data });
  }

  // POST /api/mls/messages/:messageId/ack
  static async ackMessage(req, res) {
    const data = await mlsRelayService.ackMessage({
      user: req.user,
      deviceId: req.body.deviceId,
      messageId: req.params.messageId,
    });
    res.json({ success: true, data });
  }
}

module.exports = MlsRelayController;
