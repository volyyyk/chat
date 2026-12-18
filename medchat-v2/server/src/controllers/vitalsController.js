'use strict';

/**
 * RPM / wearable vitals controller.
 * Patients manage their own measurements; doctors and clinic staff can read
 * and add measurements for patients they have appointments with.
 */

const models = require('../models');
const { AppError } = require('../middleware/errorHandler');
const rpmService = require('../services/rpmService');
const { canAccessPatient } = require('../utils/patientAccess');
const { Op } = require('sequelize');

const STAFF_ROLES = new Set(['doctor', 'clinic_admin', 'system_admin']);

function resolvePatientId(req) {
  const requested = req.body ? req.body.patientId : (req.query ? req.query.patientId : null);
  if (STAFF_ROLES.has(req.user.role)) {
    if (!requested) throw new AppError('Укажите patientId', 400, 'VALIDATION_ERROR');
    return requested;
  }
  if (!req.user.patientId) {
    throw new AppError('Профиль пациента не найден', 403, 'FORBIDDEN');
  }
  if (requested && String(requested) !== String(req.user.patientId)) {
    throw new AppError('Нельзя работать с данными другого пациента', 403, 'FORBIDDEN');
  }
  return req.user.patientId;
}

function serializeVital(v) {
  const plain = typeof v.get === 'function' ? v.get({ plain: true }) : v;
  return {
    id: plain.id,
    patientId: plain.patientId,
    type: plain.type,
    value: Number(plain.value),
    secondaryValue: plain.secondaryValue === null || plain.secondaryValue === undefined ? null : Number(plain.secondaryValue),
    unit: plain.unit,
    flag: plain.flag,
    source: plain.source,
    recordedAt: plain.recordedAt,
    notes: plain.notes,
    createdAt: plain.createdAt,
  };
}

class VitalsController {
  static async create(req, res, next) {
    try {
      const patientId = resolvePatientId(req);
      if (!(await canAccessPatient(req.user, patientId))) {
        throw new AppError('Нет доступа к пациенту', 403, 'FORBIDDEN');
      }
      const source = req.body.source === 'device' ? 'device' : 'manual';
      const validated = rpmService.validateVital(req.body, { source });
      const vital = await models.Vital.create({
        patientId,
        recordedAt: validated.recordedAt,
        source,
        type: validated.type,
        value: validated.value,
        secondaryValue: validated.secondaryValue,
        unit: validated.unit,
        flag: validated.flag,
        notes: validated.notes,
        createdBy: req.user.id,
      });
      res.status(201).json({
        success: true,
        data: serializeVital(vital),
        disclaimer: 'Отклонение рассчитано по взрослым референсным диапазонам и не является диагнозом.',
      });
    } catch (error) {
      next(error);
    }
  }

  static async importWearable(req, res, next) {
    try {
      const patientId = resolvePatientId(req);
      if (!(await canAccessPatient(req.user, patientId))) {
        throw new AppError('Нет доступа к пациенту', 403, 'FORBIDDEN');
      }
      const parsed = rpmService.parseWearableImport(req.body || {});
      const rows = parsed.samples.map((s) => ({
        patientId,
        recordedAt: s.recordedAt,
        source: parsed.source,
        type: s.type,
        value: s.value,
        secondaryValue: s.secondaryValue,
        unit: s.unit,
        flag: s.flag,
        notes: s.notes,
        createdBy: req.user.id,
      }));
      const created = await models.Vital.bulkCreate(rows);
      const flagged = rows.filter((r) => r.flag && r.flag !== 'normal').length;
      res.status(201).json({
        success: true,
        data: {
          imported: Array.isArray(created) ? created.length : rows.length,
          skipped: parsed.skipped,
          source: parsed.source,
          flagged,
        },
      });
    } catch (error) {
      next(error);
    }
  }

  static async list(req, res, next) {
    try {
      const patientId = resolvePatientId(req);
      if (!(await canAccessPatient(req.user, patientId))) {
        throw new AppError('Нет доступа к пациенту', 403, 'FORBIDDEN');
      }
      const where = { patientId };
      if (req.query.type) {
        const type = rpmService.normalizeType(req.query.type);
        if (!type) throw new AppError('Неизвестный тип показателя', 400, 'VALIDATION_ERROR');
        where.type = type;
      }
      if (req.query.from || req.query.to) {
        where.recordedAt = {};
        if (req.query.from) where.recordedAt[Op.gte] = new Date(req.query.from);
        if (req.query.to) where.recordedAt[Op.lte] = new Date(req.query.to);
      }
      const limit = Math.min(1000, Math.max(1, Number(req.query.limit) || 100));
      const rows = await models.Vital.findAll({
        where,
        order: [['recordedAt', 'DESC']],
        limit,
      });
      res.json({
        success: true,
        data: { items: rows.map(serializeVital), count: rows.length },
      });
    } catch (error) {
      next(error);
    }
  }

  static async summary(req, res, next) {
    try {
      const patientId = resolvePatientId(req);
      if (!(await canAccessPatient(req.user, patientId))) {
        throw new AppError('Нет доступа к пациенту', 403, 'FORBIDDEN');
      }
      const rows = await models.Vital.findAll({
        where: { patientId },
        order: [['recordedAt', 'DESC']],
        limit: 500,
      });
      const items = rows.map(serializeVital);
      res.json({
        success: true,
        data: {
          patientId,
          ...rpmService.summarizeVitals(items),
          totalReadings: items.length,
        },
      });
    } catch (error) {
      next(error);
    }
  }

  static async remove(req, res, next) {
    try {
      const vital = await models.Vital.findByPk(req.params.id);
      if (!vital) throw new AppError('Измерение не найдено', 404, 'NOT_FOUND');
      if (!(await canAccessPatient(req.user, vital.patientId))) {
        throw new AppError('Нет доступа к пациенту', 403, 'FORBIDDEN');
      }
      await vital.destroy();
      res.json({ success: true });
    } catch (error) {
      next(error);
    }
  }
}

module.exports = VitalsController;
