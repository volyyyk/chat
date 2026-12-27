'use strict';

/**
 * Insurance claims controller.
 * Patients submit claims for a visit; clinic staff and system admins review
 * them through explicit status transitions (submitted → in_review →
 * approved/rejected → paid).
 */

const crypto = require('crypto');
const { Op } = require('sequelize');
const models = require('../models');
const { AppError } = require('../middleware/errorHandler');
const { canAccessPatient } = require('../utils/patientAccess');

const STAFF_ROLES = new Set(['doctor', 'clinic_admin', 'system_admin']);

const TRANSITIONS = Object.freeze({
  submitted: ['in_review', 'approved', 'rejected'],
  in_review: ['approved', 'rejected'],
  approved: ['paid'],
  rejected: [],
  paid: [],
});

function plain(row) {
  return typeof row.get === 'function' ? row.get({ plain: true }) : row;
}

function generateClaimNumber() {
  const date = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  return `CLM-${date}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
}

function serializeClaim(row) {
  const c = plain(row);
  return {
    id: c.id,
    claimNumber: c.claimNumber,
    patientId: c.patientId,
    appointmentId: c.appointmentId,
    clinicId: c.clinicId,
    insurerName: c.insurerName,
    policyNumber: c.policyNumber,
    amount: Number(c.amount),
    currency: c.currency,
    services: c.services || [],
    diagnosis: c.diagnosis || null,
    status: c.status,
    submittedAt: c.submittedAt,
    reviewedBy: c.reviewedBy,
    reviewedAt: c.reviewedAt,
    decisionNotes: c.decisionNotes || null,
    paidAt: c.paidAt,
    createdAt: c.createdAt,
  };
}

class InsuranceController {
  static async create(req, res, next) {
    try {
      const body = req.body || {};
      const patientId = STAFF_ROLES.has(req.user.role)
        ? body.patientId
        : req.user.patientId;
      if (!patientId) throw new AppError('Укажите patientId', 400, 'VALIDATION_ERROR');
      if (!(await canAccessPatient(req.user, patientId))) {
        throw new AppError('Нет доступа к пациенту', 403, 'FORBIDDEN');
      }
      const insurerName = String(body.insurerName || '').trim();
      const policyNumber = String(body.policyNumber || '').trim();
      const amount = Number(body.amount);
      const currency = String(body.currency || 'RUB').toUpperCase().slice(0, 3);
      if (!insurerName || insurerName.length > 200) {
        throw new AppError('Укажите страховую компанию (insurerName)', 400, 'VALIDATION_ERROR');
      }
      if (!policyNumber || policyNumber.length > 120) {
        throw new AppError('Укажите номер полиса (policyNumber)', 400, 'VALIDATION_ERROR');
      }
      if (!Number.isFinite(amount) || amount <= 0 || amount > 100000000) {
        throw new AppError('Сумма должна быть положительным числом', 400, 'VALIDATION_ERROR');
      }
      if (!/^[A-Z]{3}$/.test(currency)) {
        throw new AppError('Некорректная валюта', 400, 'VALIDATION_ERROR');
      }
      const services = Array.isArray(body.services) ? body.services.slice(0, 50) : [];

      let appointment = null;
      if (body.appointmentId) {
        appointment = await models.Appointment.findByPk(body.appointmentId);
        if (!appointment) throw new AppError('Приём не найден', 404, 'NOT_FOUND');
        if (String(appointment.patientId) !== String(patientId)) {
          throw new AppError('Приём относится к другому пациенту', 400, 'VALIDATION_ERROR');
        }
      }

      let claim = null;
      let lastError = null;
      for (let attempt = 0; attempt < 3 && !claim; attempt += 1) {
        try {
          claim = await models.InsuranceClaim.create({
            claimNumber: generateClaimNumber(),
            patientId,
            appointmentId: appointment ? appointment.id : null,
            clinicId: body.clinicId || (appointment && appointment.clinicId) || req.user.clinicId || null,
            insurerName,
            policyNumber,
            amount,
            currency,
            services,
            diagnosis: body.diagnosis ? String(body.diagnosis).slice(0, 2000) : null,
            status: 'submitted',
            createdBy: req.user.id,
          });
        } catch (error) {
          lastError = error;
        }
      }
      if (!claim) throw lastError || new AppError('Не удалось создать обращение', 500, 'INTERNAL_ERROR');

      res.status(201).json({ success: true, data: serializeClaim(claim) });
    } catch (error) {
      next(error);
    }
  }

  static async list(req, res, next) {
    try {
      const where = {};
      if (req.user.role === 'system_admin') {
        if (req.query.clinicId) where.clinicId = req.query.clinicId;
        if (req.query.patientId) where.patientId = req.query.patientId;
      } else if (req.user.role === 'clinic_admin' && req.user.clinicId) {
        where.clinicId = req.user.clinicId;
      } else if (req.user.role === 'doctor' && req.user.doctorId) {
        const appts = await models.Appointment.findAll({
          where: { doctorId: req.user.doctorId },
          attributes: ['patientId'],
        });
        const patientIds = [...new Set(appts.map((a) => a.patientId))];
        if (patientIds.length === 0) return res.json({ success: true, data: { items: [], count: 0 } });
        where.patientId = { [Op.in]: patientIds };
      } else if (req.user.patientId) {
        where.patientId = req.user.patientId;
      } else {
        throw new AppError('Нет доступа к страховым обращениям', 403, 'FORBIDDEN');
      }
      if (req.query.status) where.status = req.query.status;
      const rows = await models.InsuranceClaim.findAll({
        where,
        order: [['createdAt', 'DESC']],
        limit: Math.min(200, Math.max(1, Number(req.query.limit) || 50)),
      });
      res.json({ success: true, data: { items: rows.map(serializeClaim), count: rows.length } });
    } catch (error) {
      next(error);
    }
  }

  static async getOne(req, res, next) {
    try {
      const claim = await models.InsuranceClaim.findByPk(req.params.id);
      if (!claim) throw new AppError('Обращение не найдено', 404, 'NOT_FOUND');
      await InsuranceController.assertReadAccess(req, plain(claim));
      res.json({ success: true, data: serializeClaim(claim) });
    } catch (error) {
      next(error);
    }
  }

  static async review(req, res, next) {
    try {
      if (!STAFF_ROLES.has(req.user.role)) {
        throw new AppError('Проверять обращения может только персонал клиники', 403, 'FORBIDDEN');
      }
      const claim = await models.InsuranceClaim.findByPk(req.params.id);
      if (!claim) throw new AppError('Обращение не найдено', 404, 'NOT_FOUND');
      const plainClaim = plain(claim);
      if (req.user.role === 'clinic_admin' && req.user.clinicId
        && String(plainClaim.clinicId) !== String(req.user.clinicId)) {
        throw new AppError('Нет доступа к обращению другой клиники', 403, 'FORBIDDEN');
      }
      const nextStatus = String((req.body || {}).status || '');
      const allowed = TRANSITIONS[plainClaim.status] || [];
      if (!allowed.includes(nextStatus)) {
        throw new AppError(
          `Переход статуса ${plainClaim.status} → ${nextStatus || '?'} недопустим`,
          409,
          'INVALID_STATUS_TRANSITION'
        );
      }
      const updates = {
        status: nextStatus,
        reviewedBy: req.user.id,
        reviewedAt: new Date(),
        decisionNotes: req.body.decisionNotes ? String(req.body.decisionNotes).slice(0, 2000) : plainClaim.decisionNotes,
      };
      if (nextStatus === 'paid') updates.paidAt = new Date();
      await claim.update(updates);
      res.json({ success: true, data: serializeClaim(claim) });
    } catch (error) {
      next(error);
    }
  }

  static async assertReadAccess(req, claim) {
    if (req.user.role === 'system_admin') return;
    if (req.user.patientId && String(req.user.patientId) === String(claim.patientId)) return;
    if (req.user.role === 'clinic_admin' && req.user.clinicId && String(req.user.clinicId) === String(claim.clinicId)) return;
    if (req.user.role === 'doctor' && req.user.doctorId) {
      const appt = await models.Appointment.findOne({
        where: { doctorId: req.user.doctorId, patientId: claim.patientId },
        attributes: ['id'],
      });
      if (appt) return;
    }
    throw new AppError('Нет доступа к обращению', 403, 'FORBIDDEN');
  }
}

module.exports = InsuranceController;
