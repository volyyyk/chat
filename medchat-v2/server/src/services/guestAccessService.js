'use strict';

/**
 * Guest access service: issuing, revoking and auditing QR invitations.
 *
 * Everything that decides «can this QR be shown / redeemed» lives here, so
 * that the doctor's own endpoint, the clinic administrator's endpoint and
 * the clinical-record import all go through one set of rules:
 *
 * - the token is 256 random bits and carries no personal data;
 * - an invitation belongs to a doctor and, when issued by an organisation,
 *   to that clinic and (optionally) to one appointment;
 * - issuing a new invitation for the same scope revokes the previous
 *   unused one, so a lost printout stops working;
 * - every issue, redemption and revocation is written to audit_logs;
 * - a guest session has its own lifetime, independent of the JWT.
 */

const crypto = require('crypto');
const models = require('../models');
const { AppError } = require('../middleware/errorHandler');
const { assertEnabled } = require('../regional/policyEngine');
const { getFrontendUrl, buildFrontendUrl } = require('../utils/frontendUrl');

const SOURCES = ['doctor_qr', 'clinic_qr', 'mis_import'];

// Гостевая сессия: срок жизни ограничен, продлевается только повторным
// предъявлением того же приглашения в пределах его срока.
function guestSessionTtlDays() {
  const raw = parseInt(process.env.GUEST_SESSION_TTL_DAYS, 10);
  const days = Number.isFinite(raw) && raw > 0 ? raw : 30;
  return Math.min(Math.max(days, 1), 90);
}

function inviteTtlDays(requested) {
  const parsed = parseInt(requested, 10);
  const days = Number.isFinite(parsed) ? parsed : 7;
  return Math.min(Math.max(days, 1), 90);
}

function inviteUrlFor(token) {
  return buildFrontendUrl('/connect', { token });
}

async function qrDataUrl(url) {
  const QRCode = require('qrcode');
  return QRCode.toDataURL(url, {
    width: 512,
    margin: 2,
    errorCorrectionLevel: 'M',
  });
}

function requestContext(req) {
  if (!req) return {};
  return {
    ipAddress: req.ip || null,
    userAgent: req.get ? req.get('user-agent') || null : null,
  };
}

/**
 * Audit trail for the whole invitation lifecycle. Failures are logged but
 * never block the operation: an audit sink problem must not lock a patient
 * out of the chat they were invited to.
 */
async function audit(action, invite, extra) {
  const payload = extra || {};
  try {
    const meta = {
      source: invite.source,
      doctorId: invite.doctorId,
      clinicId: invite.clinicId || null,
      appointmentId: invite.appointmentId || null,
      externalRecordId: invite.externalRecordId || null,
    };
    if (payload.metadata && typeof payload.metadata === 'object') {
      Object.assign(meta, payload.metadata);
    }
    await models.AuditLog.create({
      userId: payload.actorUserId || invite.issuedByUserId || null,
      doctorId: invite.doctorId || null,
      clinicId: invite.clinicId || null,
      chatId: invite.chatId || null,
      action,
      entityType: 'chat_invite',
      entityId: invite.id,
      ipAddress: payload.ipAddress || null,
      userAgent: payload.userAgent || null,
      metadata: meta,
    });
  } catch (error) {
    // eslint-disable-next-line no-console
    console.error('[audit] guest invite ' + action + ': ' + error.message);
  }
}

/**
 * Issue an invitation.
 *
 * @param {object} options
 * @param {string} options.doctorId      doctor who owns the chat (required)
 * @param {string} [options.clinicId]    clinic the QR is issued for
 * @param {string} [options.issuedByUserId] account that asked for the QR
 * @param {string} [options.appointmentId] clinical appointment, when known
 * @param {string} [options.externalRecordId] opaque id from the clinic system
 * @param {string} [options.source]      doctor_qr | clinic_qr | mis_import
 * @param {number} [options.expiresInDays]
 * @param {object} [options.req]         express request, for audit context
 */
async function issueInvite(options) {
  const opts = options || {};
  const doctorId = opts.doctorId;
  if (!doctorId) {
    throw new AppError('Doctor profile not found in token', 403, 'AUTHORIZATION_ERROR');
  }
  const source = opts.source || (opts.clinicId ? 'clinic_qr' : 'doctor_qr');
  if (!SOURCES.includes(source)) {
    throw new AppError('Unknown invitation source', 400, 'VALIDATION_ERROR');
  }

  // Профильный флаг: в юрисдикции, где гостевой доступ не разрешён
  // (current=0) или профиль неизвестен, выдача QR запрещена — политика
  // fail-closed, а не тихий дефолт.
  assertEnabled(opts.jurisdiction, 'guest_access');
  getFrontendUrl();

  const doctor = await models.Doctor.findByPk(doctorId, {
    include: [
      { model: models.User, as: 'user' },
      { model: models.Clinic, as: 'clinic' },
    ],
  });
  if (!doctor || !doctor.user || doctor.user.status !== 'active') {
    throw new AppError('Doctor profile not found or inactive', 404, 'NOT_FOUND');
  }
  if (opts.clinicId && doctor.clinicId && String(doctor.clinicId) !== String(opts.clinicId)) {
    throw new AppError('Doctor does not belong to this clinic', 403, 'AUTHORIZATION_ERROR');
  }

  // Один активный инвайт на область: старые неиспользованные отзываем.
  const scope = { doctorId, revokedAt: null, usedAt: null };
  if (opts.clinicId) scope.clinicId = opts.clinicId;
  if (opts.appointmentId) scope.appointmentId = opts.appointmentId;
  await models.ChatInvite.update({ revokedAt: new Date() }, { where: scope });

  const token = crypto.randomBytes(32).toString('hex');
  const days = inviteTtlDays(opts.expiresInDays);
  const expiresAt = new Date(Date.now() + days * 24 * 60 * 60 * 1000);

  const invite = await models.ChatInvite.create({
    token,
    doctorId,
    clinicId: opts.clinicId || null,
    appointmentId: opts.appointmentId || null,
    issuedByUserId: opts.issuedByUserId || null,
    source,
    externalRecordId: opts.externalRecordId || null,
    expiresAt,
  });

  await audit('guest_invite.created', invite, {
    actorUserId: opts.issuedByUserId || null,
    ...requestContext(opts.req),
    metadata: { expiresAt: expiresAt.toISOString(), days },
  });

  const inviteUrl = inviteUrlFor(token);
  return {
    invite,
    token,
    inviteUrl,
    qrImage: await qrDataUrl(inviteUrl),
    expiresAt,
    doctor,
  };
}

/**
 * Revoke an invitation that has not been redeemed yet. Redeemed invitations
 * are revoked too, but the guest session they created keeps working until
 * its own expiry: revoking a QR must not silently delete an active chat.
 */
async function revokeInvite(invite, options) {
  const opts = options || {};
  if (!invite) {
    throw new AppError('Invitation not found', 404, 'NOT_FOUND');
  }
  if (invite.revokedAt) {
    return invite;
  }
  await invite.update({ revokedAt: new Date() });
  await audit('guest_invite.revoked', invite, {
    actorUserId: opts.actorUserId || null,
    ...requestContext(opts.req),
  });
  return invite;
}

/**
 * Validate a token before any session is created. Returns the invite with
 * the doctor and clinic attached, or throws the same generic errors the
 * controller already answers with (no enumeration of scopes).
 */
async function findRedeemableInvite(rawToken) {
  const token = typeof rawToken === 'string' ? rawToken.trim() : '';
  if (!/^[a-f0-9]{64}$/i.test(token)) {
    throw new AppError('Некорректный токен приглашения', 400, 'VALIDATION_ERROR');
  }
  const invite = await models.ChatInvite.findOne({
    where: { token: token.toLowerCase() },
    include: [
      {
        model: models.Doctor,
        as: 'doctor',
        include: [
          { model: models.User, as: 'user' },
          { model: models.Clinic, as: 'clinic' },
        ],
      },
    ],
  });
  if (!invite) {
    throw new AppError('Приглашение не найдено', 404, 'NOT_FOUND');
  }
  if (invite.revokedAt) {
    throw new AppError('Приглашение отозвано', 410, 'INVITE_REVOKED');
  }
  if (new Date(invite.expiresAt).getTime() <= Date.now()) {
    throw new AppError('Срок действия приглашения истёк', 410, 'INVITE_EXPIRED');
  }
  return invite;
}

/**
 * Record a successful redemption: this is the moment a guest account becomes
 * bound to the invitation, so the QR stops working for anyone else.
 */
async function markRedeemed(invite, guestUserId, options) {
  const opts = options || {};
  await invite.update({
    guestUserId,
    usedAt: invite.usedAt || new Date(),
    chatId: opts.chatId || invite.chatId,
  });
  await audit('guest_invite.redeemed', invite, {
    actorUserId: guestUserId,
    ...requestContext(opts.req),
  });
  return invite;
}

module.exports = {
  SOURCES,
  guestSessionTtlDays,
  inviteTtlDays,
  inviteUrlFor,
  issueInvite,
  revokeInvite,
  findRedeemableInvite,
  markRedeemed,
  audit,
};
