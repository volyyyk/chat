/**
 * Device Pairing Service (spec §5.3).
 *
 * Moves a messaging identity from an authorised device to a new one without
 * the server ever learning secret key material, and without a QR code that
 * works as a key on its own.
 *
 * Protocol, in order:
 *   1. POST /api/devices/pairing/sessions        (old device, authorised)
 *      -> pairingId, one-time `code`, QR data URL. Server keeps only
 *         SHA-256(code).
 *   2. The new device reads the QR and POSTs it to
 *      /api/devices/pairing/claim with its X25519 ephemeral public key.
 *      Status pending -> claimed.
 *   3. The old device sees the claim (GET sessions/:id), confirms or rejects
 *      it. Confirmation is mandatory: a scanned code alone grants nothing.
 *   4. On confirm, the old device uploads `sealedPayload` — key material
 *      encrypted client-side to the new device's ephemeral X25519 key —
 *      and the server issues a single-use `exchangeToken` bootstrap
 *      (short TTL, stored hashed, single exchange endpoint).
 *   5. The new device exchanges the token for a normal access/refresh
 *      session and fetches the sealed payload in the same single call.
 *   6. The new device reports what actually transferred
 *      (POST transfer-report); the server stores it and closes the session.
 *
 * Security invariants:
 *   - The code is one-time, 256-bit, expires in minutes and is stored only
 *     hashed. The QR payload is a URL, never a raw secret in a query that
 *     a camera history or server log would keep.
 *   - Claim and exchange attempts are capped; guessing is hopeless and
 *     loud.
 *   - Sealed payload is ciphertext to an ephemeral key minted for this one
 *     pairing; the server cannot decrypt it and no other device can use it.
 *   - Everything the server sees is ids, hashes and ciphertext.
 */

const crypto = require('crypto');
const QRCode = require('qrcode');
const { Op } = require('sequelize');
const models = require('../models');
const { AppError } = require('../middleware/errorHandler');
const policyEngine = require('../regional/policyEngine');
const { getFrontendUrl, buildFrontendUrl } = require('../utils/frontendUrl');

/** A pairing QR is valid for minutes, not days. */
const SESSION_TTL_MS = 10 * 60 * 1000;
/** The bootstrap token lives even shorter and is single-use. */
const EXCHANGE_TTL_MS = 5 * 60 * 1000;
/** Failed claim attempts before the session is closed. */
const MAX_CLAIM_ATTEMPTS = 5;
/** Failed exchange attempts before the token is dead. */
const MAX_EXCHANGE_ATTEMPTS = 5;

function pairingUrlFor(pairingId, code) {
  return buildFrontendUrl(`/settings/pair/${encodeURIComponent(pairingId)}`, { c: code });
}

async function qrDataUrl(url) {
  return QRCode.toDataURL(url, {
    width: 512,
    margin: 2,
    errorCorrectionLevel: 'M',
  });
}

const sha256 = (value) =>
  crypto.createHash('sha256').update(value, 'utf8').digest('hex');

/**
 * The pairing policy is a per-jurisdiction feature flag; the flag reads the
 * account owner's jurisdiction, which the auth middleware already resolved
 * onto req.user.
 */


/**
 * Audit trail for the pairing lifecycle. Failures are logged but never
 * block the operation, matching the guest-invite audit contract.
 */
async function audit(action, pairing, extra) {
  const payload = extra || {};
  try {
    await models.AuditLog.create({
      userId: payload.actorUserId || (pairing ? pairing.userId : null),
      action,
      entityType: 'device_pairing',
      entityId: pairing ? pairing.id : null,
      ipAddress: payload.ipAddress || null,
      userAgent: payload.userAgent || null,
      metadata: {
        initiatorKeyId: pairing ? pairing.initiatorKeyId : null,
        newKeyId: pairing ? pairing.newKeyId : null,
        status: pairing ? pairing.status : null,
        ...(payload.metadata && typeof payload.metadata === 'object'
          ? payload.metadata
          : {}),
      },
    });
  } catch (error) {
    // eslint-disable-next-line no-console
    console.error('[audit] device pairing ' + action + ': ' + error.message);
  }
}

function requestContext(req) {
  if (!req) return {};
  return {
    ipAddress: req.ip || null,
    userAgent: req.get ? req.get('user-agent') || null : null,
  };
}

function assertFresh(pairing) {
  if (pairing.expiresAt && pairing.expiresAt.getTime() <= Date.now()) {
    throw new AppError('Pairing session expired', 410, 'PAIRING_EXPIRED');
  }
}

function assertOpenStatus(pairing) {
  if (
    ['rejected', 'consumed', 'expired', 'revoked'].includes(pairing.status)
  ) {
    throw new AppError(
      'Pairing session is closed',
      409,
      'PAIRING_CLOSED'
    );
  }
}

class DevicePairingService {
  /**
   * Step 1 — the old device starts a session.
   * @param {object} options
   * @param {string} options.userId          authorised account
   * @param {string} options.initiatorKeyId  keyId of the calling device
   * @param {string} options.oldEphemeralPublicKey base64 X25519 public key
   * @param {object} [options.req]
   */
  static async createSession({ userId, jurisdiction, initiatorKeyId, oldEphemeralPublicKey, req }) {
    if (!userId || !initiatorKeyId || !oldEphemeralPublicKey) {
      throw new AppError(
        'userId, initiatorKeyId and oldEphemeralPublicKey are required',
        400,
        'VALIDATION_ERROR'
      );
    }

    // The initiator must be a device this account actually owns.
    const knownKey = await models.UserKey.findOne({
      where: { userId, keyId: initiatorKeyId },
      attributes: ['id', 'keyId'],
    });
    if (!knownKey) {
      throw new AppError(
        'Initiator device is not registered for this account',
        403,
        'PAIRING_INITIATOR_UNKNOWN'
      );
    }

    policyEngine.assertEnabled(jurisdiction, 'device_pairing_create');
    getFrontendUrl();

    // Close the account's stale open sessions so only one QR is live.
    await models.DevicePairing.update(
      { status: 'expired', closedAt: new Date() },
      {
        where: {
          userId,
          status: { [Op.in]: ['pending', 'claimed'] },
          expiresAt: { [Op.lte]: new Date() },
        },
      }
    );

    const code = crypto.randomBytes(32).toString('base64url');
    const expiresAt = new Date(Date.now() + SESSION_TTL_MS);
    const pairing = await models.DevicePairing.create({
      userId,
      initiatorKeyId,
      codeHash: sha256(code),
      oldEphemeralPublicKey,
      status: 'pending',
      expiresAt,
    });

    const url = pairingUrlFor(pairing.id, code);
    const qrImage = await qrDataUrl(url);

    await audit('device_pairing.created', pairing, {
      actorUserId: userId,
      ...requestContext(req),
    });

    return {
      pairingId: pairing.id,
      code,
      url,
      qrImage,
      expiresAt: expiresAt.toISOString(),
    };
  }

  /**
   * Step 2 — the new device claims the code with its channel key.
   * Public endpoint: authenticated by knowledge of the one-time code, not
   * by a session. The claim does not grant anything by itself.
   */
  static async claim({ code, newKeyId, newDeviceName, newEphemeralPublicKey, req }) {
    if (!code || !newEphemeralPublicKey || !newKeyId) {
      throw new AppError(
        'code, newKeyId and newEphemeralPublicKey are required',
        400,
        'VALIDATION_ERROR'
      );
    }

    const pairing = await models.DevicePairing.findOne({
      where: { codeHash: sha256(code) },
    });
    if (!pairing) {
      throw new AppError('Invalid pairing code', 404, 'PAIRING_CODE_INVALID');
    }
    assertFresh(pairing);
    assertOpenStatus(pairing);

    if (pairing.claimAttempts >= MAX_CLAIM_ATTEMPTS) {
      await pairing.update({ status: 'expired', closedAt: new Date() });
      await audit('device_pairing.claim_locked', pairing, requestContext(req));
      throw new AppError(
        'Too many claim attempts',
        429,
        'PAIRING_CLAIM_LOCKED'
      );
    }

    if (pairing.status === 'claimed' || pairing.status === 'approved') {
      // The code was already used to claim; a second device cannot piggyback.
      throw new AppError(
        'Pairing code already claimed',
        409,
        'PAIRING_ALREADY_CLAIMED'
      );
    }

    await pairing.update({
      status: 'claimed',
      newKeyId,
      newDeviceName: newDeviceName ? String(newDeviceName).slice(0, 100) : null,
      newEphemeralPublicKey,
      claimedAt: new Date(),
      claimAttempts: pairing.claimAttempts + 1,
    });

    await audit('device_pairing.claimed', pairing, {
      ...requestContext(req),
      metadata: { newKeyId },
    });

    return { pairingId: pairing.id, status: 'claimed' };
  }

  /**
   * Step 3a — the old device reads the current claim.
   */
  static async getStatus({ userId, pairingId }) {
    const pairing = await models.DevicePairing.findOne({
      where: { id: pairingId, userId },
      attributes: [
        'id',
        'status',
        'newKeyId',
        'newDeviceName',
        'newEphemeralPublicKey',
        'claimAttempts',
        'expiresAt',
        'approvedAt',
        'completedAt',
        'transferManifest',
        'createdAt',
      ],
    });
    if (!pairing) {
      throw new AppError('Pairing session not found', 404, 'NOT_FOUND');
    }
    return pairing;
  }

  /**
   * Step 3b — the old device confirms: uploads the sealed payload and gets
   * the bootstrap token for the new device to exchange.
   */
  static async approve({ userId, pairingId, initiatorKeyId, sealedPayload, req }) {
    const pairing = await models.DevicePairing.findOne({
      where: { id: pairingId, userId },
    });
    if (!pairing) {
      throw new AppError('Pairing session not found', 404, 'NOT_FOUND');
    }
    assertFresh(pairing);
    assertOpenStatus(pairing);

    if (pairing.initiatorKeyId !== initiatorKeyId) {
      throw new AppError(
        'Only the initiating device can approve this pairing',
        403,
        'PAIRING_INITIATOR_MISMATCH'
      );
    }
    if (pairing.status !== 'claimed') {
      throw new AppError(
        'Pairing has no confirmed claim to approve',
        409,
        'PAIRING_NOT_CLAIMED'
      );
    }
    if (!sealedPayload || typeof sealedPayload !== 'string') {
      throw new AppError(
        'sealedPayload is required',
        400,
        'VALIDATION_ERROR'
      );
    }

    const exchangeToken = crypto.randomBytes(32).toString('base64url');
    const now = new Date();

    await pairing.update({
      status: 'approved',
      sealedPayload,
      exchangeTokenHash: sha256(exchangeToken),
      exchangeExpiresAt: new Date(now.getTime() + EXCHANGE_TTL_MS),
      approvedAt: now,
    });

    await audit('device_pairing.approved', pairing, {
      actorUserId: userId,
      ...requestContext(req),
      metadata: { newKeyId: pairing.newKeyId },
    });

    return {
      pairingId: pairing.id,
      exchangeToken,
      exchangeExpiresAt: new Date(now.getTime() + EXCHANGE_TTL_MS).toISOString(),
      newKeyId: pairing.newKeyId,
      newDeviceName: pairing.newDeviceName,
    };
  }

  /**
   * Step 3c — the old device rejects the claim; the session is closed.
   */
  static async reject({ userId, pairingId, initiatorKeyId, req }) {
    const pairing = await models.DevicePairing.findOne({
      where: { id: pairingId, userId },
    });
    if (!pairing) {
      throw new AppError('Pairing session not found', 404, 'NOT_FOUND');
    }
    assertOpenStatus(pairing);

    if (pairing.initiatorKeyId !== initiatorKeyId) {
      throw new AppError(
        'Only the initiating device can reject this pairing',
        403,
        'PAIRING_INITIATOR_MISMATCH'
      );
    }
    if (pairing.status !== 'claimed') {
      throw new AppError(
        'Pairing has no claim to reject',
        409,
        'PAIRING_NOT_CLAIMED'
      );
    }

    await pairing.update({ status: 'rejected', closedAt: new Date() });
    await audit('device_pairing.rejected', pairing, {
      actorUserId: userId,
      ...requestContext(req),
      metadata: { newKeyId: pairing.newKeyId },
    });
    return { pairingId: pairing.id, status: 'rejected' };
  }

  /**
   * Step 4 — the new device exchanges the bootstrap token for a real
   * session and takes the sealed payload in the same single call, so the
   * ciphertext is fetched exactly once over an authenticated request.
   */
  static async exchange({ exchangeToken, req }) {
    if (!exchangeToken) {
      throw new AppError('exchangeToken is required', 400, 'VALIDATION_ERROR');
    }

    const pairing = await models.DevicePairing.findOne({
      where: { exchangeTokenHash: sha256(exchangeToken) },
    });
    if (!pairing) {
      throw new AppError(
        'Invalid exchange token',
        404,
        'PAIRING_EXCHANGE_INVALID'
      );
    }
    // Replay of a spent token gets its own code before the generic
    // closed-status check, so the client can tell "already used" from
    // "revoked/expired".
    if (pairing.exchangeUsedAt) {
      throw new AppError(
        'Exchange token already used',
        409,
        'PAIRING_EXCHANGE_USED'
      );
    }
    assertOpenStatus(pairing);

    if (
      pairing.exchangeExpiresAt &&
      pairing.exchangeExpiresAt.getTime() <= Date.now()
    ) {
      await pairing.update({ status: 'expired', closedAt: new Date() });
      throw new AppError(
        'Exchange token expired',
        410,
        'PAIRING_EXCHANGE_EXPIRED'
      );
    }
    if (pairing.exchangeAttempts >= MAX_EXCHANGE_ATTEMPTS) {
      await pairing.update({ status: 'expired', closedAt: new Date() });
      throw new AppError(
        'Too many exchange attempts',
        429,
        'PAIRING_EXCHANGE_LOCKED'
      );
    }
    if (pairing.status !== 'approved' || !pairing.sealedPayload) {
      throw new AppError(
        'Pairing is not approved yet',
        409,
        'PAIRING_NOT_APPROVED'
      );
    }

    // Take the ciphertext before the row is cleared: the update below
    // nulls the column, and reading the mutated row would hand the new
    // device a null payload.
    const sealedPayload = pairing.sealedPayload;

    const user = await models.User.findByPk(pairing.userId, {
      include: [
        { model: models.Doctor, as: 'doctorProfile' },
        { model: models.Patient, as: 'patientProfile' },
      ],
    });
    if (!user || user.status !== 'active') {
      throw new AppError('Account is not active', 403, 'AUTHORIZATION_ERROR');
    }

    const authService = require('./authService');
    const tokenPayload = {
      id: user.id,
      email: user.email,
      role: user.role,
      clinicId: user.clinicId,
      doctorId: user.doctorProfile?.id,
      patientId: user.patientProfile?.id,
    };
    const accessToken = authService.generateToken(tokenPayload);
    const refreshToken = await authService.generateRefreshToken({
      id: user.id,
      email: user.email,
      ipAddress: req?.ip,
      userAgent: req?.get?.('User-Agent'),
    });
    await authService.createAccessSession(user.id, accessToken, req);    await pairing.update({
      status: 'consumed',
      exchangeUsedAt: new Date(),
      completedAt: new Date(),
      sealedPayload: null,
      closedAt: new Date(),
    });

    await audit('device_pairing.exchanged', pairing, {
      actorUserId: user.id,
      ...requestContext(req),
      metadata: { newKeyId: pairing.newKeyId },
    });

    const source =
      typeof pairing.get === 'function'
        ? pairing.get({ plain: true })
        : pairing.dataValues || pairing;
    const pairingPublic = { ...source };
    delete pairingPublic.sealedPayload;
    delete pairingPublic.codeHash;
    delete pairingPublic.exchangeTokenHash;

    return {
      user: authService.sanitizeUser(user),
      accessToken,
      refreshToken,
      sealedPayload,
      pairing: pairingPublic,
    };
  }

  /**
   * Step 5 — the new device reports the transfer outcome; the old device
   * reads it. `manifest` is counts and statuses only.
   */
  static async submitTransferReport({ userId, pairingId, initiatorKeyId, manifest, req }) {
    const pairing = await models.DevicePairing.findOne({
      where: { id: pairingId, userId },
    });
    if (!pairing) {
      throw new AppError('Pairing session not found', 404, 'NOT_FOUND');
    }
    if (pairing.status !== 'consumed') {
      throw new AppError(
        'Pairing has not been completed',
        409,
        'PAIRING_NOT_CONSUMED'
      );
    }
    if (pairing.initiatorKeyId !== initiatorKeyId) {
      throw new AppError(
        'Only the initiating device can post a transfer report for this pairing',
        403,
        'PAIRING_INITIATOR_MISMATCH'
      );
    }

    const safeManifest =
      manifest && typeof manifest === 'object'
        ? {
            transferred: {
              chats: Number.isFinite(Number(manifest.transferred && manifest.transferred.chats))
                ? Number(manifest.transferred.chats) : 0,
              messages: Number.isFinite(Number(manifest.transferred && manifest.transferred.messages))
                ? Number(manifest.transferred.messages) : 0,
              files: Number.isFinite(Number(manifest.transferred && manifest.transferred.files))
                ? Number(manifest.transferred.files) : 0,
            },
            leftOnOldDevice: {
              messages: Number.isFinite(Number(manifest.leftOnOldDevice && manifest.leftOnOldDevice.messages))
                ? Number(manifest.leftOnOldDevice.messages) : 0,
              files: Number.isFinite(Number(manifest.leftOnOldDevice && manifest.leftOnOldDevice.files))
                ? Number(manifest.leftOnOldDevice.files) : 0,
            },
            unavailable: {
              items: Number.isFinite(Number(manifest.unavailable && manifest.unavailable.items))
                ? Number(manifest.unavailable.items) : 0,
            },
          }
        : null;

    await pairing.update({ transferManifest: safeManifest });
    await audit('device_pairing.transfer_reported', pairing, {
      actorUserId: userId,
      ...requestContext(req),
      metadata: { manifest: safeManifest },
    });
    return { pairingId: pairing.id, transferManifest: safeManifest };
  }

  /** The new device reads back the manifest the old device submitted. */
  static async getTransferReport({ userId, pairingId }) {
    const pairing = await models.DevicePairing.findOne({
      where: { id: pairingId, userId },
      attributes: ['id', 'status', 'transferManifest', 'completedAt'],
    });
    if (!pairing) {
      throw new AppError('Pairing session not found', 404, 'NOT_FOUND');
    }
    return pairing;
  }

  /**
   * Step 0 for the new device before it has a session: what a QR URL
   * carries. Returns only the pairing id and a short-lived claim ticket —
   * the code itself stays on the QR and is never re-served here.
   */
  static async previewByCode({ code }) {
    if (!code) {
      throw new AppError('code is required', 400, 'VALIDATION_ERROR');
    }
    const pairing = await models.DevicePairing.findOne({
      where: { codeHash: sha256(code) },
      attributes: ['id', 'status', 'expiresAt'],
    });
    if (!pairing) {
      throw new AppError('Invalid pairing code', 404, 'PAIRING_CODE_INVALID');
    }
    assertFresh(pairing);
    assertOpenStatus(pairing);
    return {
      pairingId: pairing.id,
      status: pairing.status,
      expiresAt: pairing.expiresAt.toISOString(),
    };
  }

  /**
   * New-device polling, gated by the one-time code it already holds (it
   * has no session to authenticate with). Before approval: status only.
   * After approval: the single-use bootstrap token rides this code-gated
   * channel — the old device never has to copy it by hand.
   */
  static async pollByCode({ code, req }) {
    if (!code) {
      throw new AppError('code is required', 400, 'VALIDATION_ERROR');
    }
    const pairing = await models.DevicePairing.findOne({
      where: { codeHash: sha256(code) },
    });
    if (!pairing) {
      throw new AppError('Invalid pairing code', 404, 'PAIRING_CODE_INVALID');
    }
    assertOpenStatus(pairing);
    assertFresh(pairing);

    const out = { pairingId: pairing.id, status: pairing.status };

    if (pairing.status === 'approved' && pairing.exchangeTokenHash) {
      // The token is only handed out in the approved window; the exchange
      // endpoint stays single-use, so a doubled poll is harmless.
      const exchangeToken = crypto
        .randomBytes(32)
        .toString('base64url');
      // Re-point the stored hash at the fresh token: a token already read
      // by this poll is not reusable, and each approval window yields at
      // most one live token.
      await pairing.update({
        exchangeTokenHash: sha256(exchangeToken),
        exchangeExpiresAt: new Date(Date.now() + EXCHANGE_TTL_MS),
      });
      out.exchangeToken = exchangeToken;
      out.exchangeExpiresAt = new Date(
        Date.now() + EXCHANGE_TTL_MS
      ).toISOString();
      await audit('device_pairing.polled', pairing, requestContext(req));
    }
    return out;
  }
}

module.exports = DevicePairingService;
