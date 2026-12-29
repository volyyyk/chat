'use strict';

/**
 * Consent ledger controller (152-FZ / 323-FZ).
 * The account records its own consents (personal data, medical intervention,
 * telemedicine, AI processing), can withdraw them (append-only: withdrawnAt),
 * and clinical staff with an existing appointment can read the patient's
 * ledger. Every change is written to AuditLog.
 */

const models = require('../models');
const { AppError } = require('../middleware/errorHandler');
const { canAccessPatient } = require('../utils/patientAccess');

const CONSENT_TYPES = new Set([
  'personal_data',
  'medical_intervention',
  'telemedicine',
  'ai_processing',
]);
const CONSENT_SOURCES = new Set(['web', 'mobile', 'desktop', 'android', 'guest']);

function serialize(row) {
  const plain = typeof row.get === 'function' ? row.get({ plain: true }) : row;
  return {
    id: plain.id,
    userId: plain.userId,
    patientId: plain.patientId,
    type: plain.type,
    version: plain.version,
    fullName: plain.fullName,
    source: plain.source,
    acceptedAt: plain.acceptedAt,
    withdrawnAt: plain.withdrawnAt,
  };
}

async function writeAudit(user, action, consent, extra = {}) {
  if (!models.AuditLog || typeof models.AuditLog.create !== 'function') return;
  await models.AuditLog.create({
    userId: user.id,
    patientId: consent.patientId || user.patientId || null,
    action,
    entityType: 'consent',
    entityId: consent.id,
    ...extra,
  });
}

class ConsentController {
  static async listMine(req, res, next) {
    try {
      const rows = await models.Consent.findAll({
        where: { userId: req.user.id },
        order: [['acceptedAt', 'DESC']],
      });
      res.json({ success: true, data: rows.map(serialize) });
    } catch (error) {
      next(error);
    }
  }

  static async grant(req, res, next) {
    try {
      const { type, version, fullName, source = 'web' } = req.body || {};
      if (!CONSENT_TYPES.has(type)) {
        throw new AppError('Неизвестный тип согласия', 400, 'VALIDATION_ERROR');
      }
      if (!version || typeof version !== 'string' || version.length > 32) {
        throw new AppError('Укажите версию документа согласия', 400, 'VALIDATION_ERROR');
      }
      if (!CONSENT_SOURCES.has(source)) {
        throw new AppError('Неизвестный источник согласия', 400, 'VALIDATION_ERROR');
      }
      if (fullName !== undefined && fullName !== null && (typeof fullName !== 'string' || fullName.length > 200)) {
        throw new AppError('Слишком длинное ФИО', 400, 'VALIDATION_ERROR');
      }

      const row = await models.Consent.create({
        userId: req.user.id,
        patientId: req.user.patientId || null,
        type,
        version,
        fullName: fullName ? fullName.trim() : null,
        source,
        acceptedAt: new Date(),
        ipAddress: req.ip || null,
        createdBy: req.user.id,
      });
      await writeAudit(req.user, 'consent_granted', row);
      res.status(201).json({ success: true, data: serialize(row) });
    } catch (error) {
      next(error);
    }
  }

  static async withdraw(req, res, next) {
    try {
      const { id } = req.params;
      const row = await models.Consent.findOne({ where: { id } });
      if (!row) throw new AppError('Согласие не найдено', 404, 'NOT_FOUND');
      const isAdmin = req.user.role === 'system_admin';
      if (!isAdmin && String(row.userId) !== String(req.user.id)) {
        throw new AppError('Нельзя отозвать чужое согласие', 403, 'FORBIDDEN');
      }
      if (row.withdrawnAt) {
        throw new AppError('Согласие уже отозвано', 400, 'ALREADY_WITHDRAWN');
      }
      const withdrawnAt = new Date();
      await row.update({ withdrawnAt });
      await writeAudit(req.user, 'consent_withdrawn', row);
      res.json({ success: true, data: serialize(row) });
    } catch (error) {
      next(error);
    }
  }

  static async patientConsents(req, res, next) {
    try {
      const { patientId } = req.params;
      const allowed = await canAccessPatient(req.user, patientId);
      if (!allowed) {
        throw new AppError('Нельзя смотреть согласия другого пациента', 403, 'FORBIDDEN');
      }
      const rows = await models.Consent.findAll({
        where: { patientId },
        order: [['acceptedAt', 'DESC']],
      });
      res.json({ success: true, data: rows.map(serialize) });
    } catch (error) {
      next(error);
    }
  }
}

module.exports = ConsentController;
