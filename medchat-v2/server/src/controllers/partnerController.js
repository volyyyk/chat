'use strict';

/**
 * Partner API: read-only integration surface for clinics and practice
 * management systems. Scope and visibility follow the owning user's role:
 * doctors see their own appointments, clinic admins their clinic's,
 * system admins everything.
 */

const models = require('../models');
const { AppError } = require('../middleware/errorHandler');
const FhirController = require('./fhirController');

const APPOINTMENT_ATTRS = [
  'id', 'doctorId', 'patientId', 'clinicId', 'status',
  'appointmentType', 'startTime', 'endTime', 'createdAt',
];
const PATIENT_ATTRS = ['id', 'patientNumber', 'gender', 'age', 'dateOfBirth', 'status'];

function plain(row) {
  return typeof row.get === 'function' ? row.get({ plain: true }) : row;
}

function scopeWhere(user) {
  if (user.role === 'doctor' && user.doctorId) return { doctorId: user.doctorId };
  if (user.role === 'clinic_admin' && user.clinicId) return { clinicId: user.clinicId };
  if (user.role === 'system_admin') return {};
  if (user.role === 'patient' && user.patientId) return { patientId: user.patientId };
  throw new AppError('Ключ не привязан к профилю с доступом к данным', 403, 'FORBIDDEN');
}

class PartnerController {
  static async me(req, res, next) {
    try {
      res.json({
        success: true,
        data: {
          userId: req.user.id,
          role: req.user.role,
          doctorId: req.user.doctorId,
          patientId: req.user.patientId,
          clinicId: req.user.clinicId,
          apiKey: req.user.apiKey,
        },
      });
    } catch (error) {
      next(error);
    }
  }

  static async appointments(req, res, next) {
    try {
      const where = { ...scopeWhere(req.user) };
      const status = req.query.status ? String(req.query.status).slice(0, 40) : null;
      if (status) where.status = status;
      const limit = Math.min(Number(req.query.limit) || 100, 500);
      const rows = await models.Appointment.findAll({
        where,
        attributes: APPOINTMENT_ATTRS,
        order: [['startTime', 'DESC']],
        limit,
      });
      res.json({ success: true, data: rows.map(plain) });
    } catch (error) {
      next(error);
    }
  }

  static async patients(req, res, next) {
    try {
      const where = { ...scopeWhere(req.user) };
      const rows = await models.Appointment.findAll({
        where,
        attributes: [[models.sequelize.fn('DISTINCT', models.sequelize.col('patient_id')), 'patientId']],
        limit: 1000,
        raw: true,
      });
      const patientIds = rows.map((r) => r.patientId).filter(Boolean);
      if (patientIds.length === 0) return res.json({ success: true, data: [] });
      const patients = await models.Patient.findAll({
        where: { id: patientIds },
        attributes: PATIENT_ATTRS,
        order: [['createdAt', 'DESC']],
      });
      res.json({ success: true, data: patients.map(plain) });
    } catch (error) {
      next(error);
    }
  }

  // The FHIR export enforces its own access rules against req.user, which
  // partnerAuth builds in the same shape as the session middleware.
  static patientFhir(req, res, next) {
    return FhirController.patientEverything(req, res, next);
  }
}

module.exports = PartnerController;
