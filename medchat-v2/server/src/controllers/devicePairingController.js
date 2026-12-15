/**
 * Device Pairing Controller (spec §5.3).
 *
 * Thin HTTP layer over devicePairingService. The claim endpoint is public
 * (the new device has no session yet); everything else sits behind the
 * normal auth middleware, and the initiator checks live in the service.
 */

const devicePairingService = require('../services/devicePairingService');
const { AppError } = require('../middleware/errorHandler');
const authCookie = require('../utils/authCookie');

// Ciphertext bound for the new device; big enough for a full key bundle,
// small enough to not be a free storage bucket.
const MAX_SEALED_PAYLOAD_CHARS = 64 * 1024;

function requireString(value, field, max = 256) {
  if (typeof value !== 'string' || value.length === 0 || value.length > max) {
    throw new AppError(`${field} is required`, 400, 'VALIDATION_ERROR');
  }
  return value;
}

class DevicePairingController {
  // POST /api/devices/pairing/sessions  (authorised old device)
  static async createSession(req, res) {
    const session =
      await devicePairingService.createSession({
        userId: req.user.id,
        jurisdiction: req.user.jurisdiction,
        initiatorKeyId: requireString(req.body.initiatorKeyId, 'initiatorKeyId', 64),
        oldEphemeralPublicKey: requireString(
          req.body.oldEphemeralPublicKey,
          'oldEphemeralPublicKey',
          128
        ),
        req,
      });
    res.status(201).json({ success: true, data: session });
  }

  // POST /api/devices/pairing/claim  (public — the new device, no session)
  static async claim(req, res) {
    const result = await devicePairingService.claim({
      code: requireString(req.body.code, 'code', 128),
      newKeyId: requireString(req.body.newKeyId, 'newKeyId', 64),
      newDeviceName:
        typeof req.body.newDeviceName === 'string'
          ? req.body.newDeviceName
          : undefined,
      newEphemeralPublicKey: requireString(
        req.body.newEphemeralPublicKey,
        'newEphemeralPublicKey',
        128
      ),
      req,
    });
    res.json({ success: true, data: result });
  }

  // GET /api/devices/pairing/sessions/:id  (old device polls)
  static async getStatus(req, res) {
    const data = await devicePairingService.getStatus({
      userId: req.user.id,
      pairingId: req.params.id,
    });
    res.json({ success: true, data });
  }

  // POST /api/devices/pairing/sessions/:id/approve  (old device confirms)
  static async approve(req, res) {
    const data = await devicePairingService.approve({
      userId: req.user.id,
      pairingId: req.params.id,
      initiatorKeyId: requireString(req.body.initiatorKeyId, 'initiatorKeyId', 64),
      sealedPayload: requireString(
        req.body.sealedPayload,
        'sealedPayload',
        MAX_SEALED_PAYLOAD_CHARS
      ),
      req,
    });
    res.json({ success: true, data });
  }

  // POST /api/devices/pairing/sessions/:id/reject  (old device declines)
  static async reject(req, res) {
    const data = await devicePairingService.reject({
      userId: req.user.id,
      pairingId: req.params.id,
      initiatorKeyId: requireString(req.body.initiatorKeyId, 'initiatorKeyId', 64),
      req,
    });
    res.json({ success: true, data });
  }

  // POST /api/devices/pairing/exchange  (public, single-use token)
  static async exchange(req, res) {
    const data = await devicePairingService.exchange({
      exchangeToken: requireString(req.body.exchangeToken, 'exchangeToken', 128),
      req,
    });
    // Same transport contract as login: browsers get the session as
    // HttpOnly cookies and never see the JWTs in JS; native clients get
    // them in the body.
    authCookie.sendAuthResult(req, res, data, 200);
  }

  // POST /api/devices/pairing/poll  (public — code-gated new-device polling)
  static async poll(req, res) {
    const data = await devicePairingService.pollByCode({
      code: requireString(req.body.code, 'code', 128),
      req,
    });
    res.json({ success: true, data });
  }

  // POST /api/devices/pairing/preview  (public — code-gated pre-claim probe)
  static async preview(req, res) {
    const data = await devicePairingService.previewByCode({
      code: requireString(req.body.code, 'code', 128),
    });
    res.json({ success: true, data });
  }

  // POST /api/devices/pairing/sessions/:id/transfer-report  (old device)
  static async submitTransferReport(req, res) {
    const data = await devicePairingService.submitTransferReport({
      userId: req.user.id,
      pairingId: req.params.id,
      initiatorKeyId: requireString(req.body.initiatorKeyId, 'initiatorKeyId', 64),
      manifest: req.body.manifest,
      req,
    });
    res.json({ success: true, data });
  }

  // GET /api/devices/pairing/sessions/:id/transfer-report  (either device)
  static async getTransferReport(req, res) {
    const data = await devicePairingService.getTransferReport({
      userId: req.user.id,
      pairingId: req.params.id,
    });
    res.json({ success: true, data });
  }
}

module.exports = DevicePairingController;
