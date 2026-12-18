'use strict';

/**
 * Virtual waiting room controller.
 * Patients join a clinic/doctor queue with complaints and vitals; triage
 * assigns a priority level with explained reasons. Staff see the queue
 * ordered by triage priority and call patients. Emergency entries are shown
 * first with an explicit instruction to seek urgent care.
 */

const models = require('../models');
const { AppError } = require('../middleware/errorHandler');
const triageService = require('../services/triageService');
const { Op } = require('sequelize');

const STAFF_ROLES = new Set(['doctor', 'clinic_admin', 'system_admin']);
const ACTIVE_STATUSES = ['waiting', 'called', 'in_consultation'];

function plain(row) {
  return typeof row.get === 'function' ? row.get({ plain: true }) : row;
}

function sortQueue(rows) {
  return [...rows].sort((a, b) => {
    const rankDiff = triageService.levelRank(b.triageLevel) - triageService.levelRank(a.triageLevel);
    if (rankDiff !== 0) return rankDiff;
    return new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime();
  });
}

function serializeEntry(row, position) {
  const plainRow = plain(row);
  return {
    id: plainRow.id,
    clinicId: plainRow.clinicId,
    doctorId: plainRow.doctorId,
    patientId: plainRow.patientId,
    appointmentId: plainRow.appointmentId,
    reason: plainRow.reason,
    symptoms: plainRow.symptoms,
    ageYears: plainRow.ageYears,
    triage: {
      level: plainRow.triageLevel,
      score: plainRow.triageScore,
      reasons: plainRow.triageReasons || [],
      redFlags: plainRow.triageRedFlags || [],
      requiresImmediateCare: plainRow.triageLevel === 'emergency',
      recommendedAction: triageService.LEVEL_ACTIONS[plainRow.triageLevel],
      disclaimer: 'Сортировка выполнена автоматически по правилам и не является диагнозом.',
    },
    status: plainRow.status,
    position: position ?? null,
    calledAt: plainRow.calledAt,
    completedAt: plainRow.completedAt,
    createdAt: plainRow.createdAt,
  };
}

function queueScope(req) {
  if (req.user.role === 'doctor') {
    if (!req.user.doctorId) throw new AppError('Профиль врача не найден', 403, 'FORBIDDEN');
    return { doctorId: req.user.doctorId };
  }
  if (req.user.role === 'clinic_admin') {
    if (!req.query.clinicId && !req.user.clinicId) {
      throw new AppError('Укажите clinicId', 400, 'VALIDATION_ERROR');
    }
    return { clinicId: req.query.clinicId || req.user.clinicId };
  }
  const scope = {};
  if (req.query.clinicId) scope.clinicId = req.query.clinicId;
  if (req.query.doctorId) scope.doctorId = req.query.doctorId;
  return scope;
}

async function positionInQueue(entry) {
  const where = {
    status: { [Op.in]: ['waiting', 'called', 'in_consultation'] },
  };
  if (entry.clinicId) where.clinicId = entry.clinicId;
  if (entry.doctorId) where.doctorId = entry.doctorId;
  if (!entry.clinicId && !entry.doctorId) {
    where.clinicId = null;
    where.doctorId = null;
  }
  const active = await models.WaitingRoomEntry.findAll({ where });
  const sorted = sortQueue(active.map(plain));
  const index = sorted.findIndex((r) => String(r.id) === String(entry.id));
  return index === -1 ? null : index + 1;
}

class WaitingRoomController {
  static async join(req, res, next) {
    try {
      if (!req.user.patientId) {
        throw new AppError('Присоединиться к очереди может только пациент', 403, 'FORBIDDEN');
      }
      const { reason, symptoms, ageYears, clinicId, doctorId, appointmentId, vitals } = req.body || {};
      if (!reason || typeof reason !== 'string' || reason.trim().length < 3) {
        throw new AppError('Опишите причину обращения (поле reason)', 400, 'VALIDATION_ERROR');
      }
      if (reason.length > 4000) {
        throw new AppError('Слишком длинное описание причины', 400, 'VALIDATION_ERROR');
      }
      const existing = await models.WaitingRoomEntry.findOne({
        where: {
          patientId: req.user.patientId,
          status: { [Op.in]: ACTIVE_STATUSES },
        },
        order: [['createdAt', 'DESC']],
      });
      if (existing) {
        const position = await positionInQueue(plain(existing));
        return res.status(200).json({
          success: true,
          data: serializeEntry(existing, position),
          existing: true,
        });
      }

      const vitalsForTriage = Array.isArray(vitals) ? vitals.slice(0, 20) : [];
      const triage = triageService.assessTriage({
        reason,
        symptoms,
        ageYears,
        vitals: vitalsForTriage,
      });

      const entry = await models.WaitingRoomEntry.create({
        clinicId: clinicId || null,
        doctorId: doctorId || null,
        patientId: req.user.patientId,
        appointmentId: appointmentId || null,
        reason: reason.trim(),
        symptoms: symptoms || null,
        ageYears: Number.isFinite(Number(ageYears)) ? Number(ageYears) : null,
        triageLevel: triage.level,
        triageScore: triage.score,
        triageReasons: triage.reasons,
        triageRedFlags: triage.redFlags,
        status: 'waiting',
        createdBy: req.user.id,
      });
      const position = await positionInQueue(plain(entry));
      const payload = serializeEntry(entry, position);
      payload.recommendedAction = triage.recommendedAction;
      res.status(201).json({ success: true, data: payload });
    } catch (error) {
      next(error);
    }
  }

  static async my(req, res, next) {
    try {
      if (!req.user.patientId) {
        throw new AppError('Профиль пациента не найден', 403, 'FORBIDDEN');
      }
      const entry = await models.WaitingRoomEntry.findOne({
        where: {
          patientId: req.user.patientId,
          status: { [Op.in]: ACTIVE_STATUSES },
        },
        order: [['createdAt', 'DESC']],
      });
      if (!entry) {
        return res.json({ success: true, data: null });
      }
      const position = await positionInQueue(plain(entry));
      res.json({ success: true, data: serializeEntry(entry, position) });
    } catch (error) {
      next(error);
    }
  }

  static async queue(req, res, next) {
    try {
      if (!STAFF_ROLES.has(req.user.role)) {
        throw new AppError('Очередь доступна только медицинскому персоналу', 403, 'FORBIDDEN');
      }
      const scope = queueScope(req);
      const where = { status: { [Op.in]: ACTIVE_STATUSES }, ...scope };
      const rows = await models.WaitingRoomEntry.findAll({
        where,
        order: [['createdAt', 'ASC']],
        limit: 200,
      });
      const sorted = sortQueue(rows.map(plain));
      res.json({
        success: true,
        data: {
          items: sorted.map((row, index) => serializeEntry(row, index + 1)),
          count: sorted.length,
        },
      });
    } catch (error) {
      next(error);
    }
  }

  static async call(req, res, next) {
    try {
      if (!STAFF_ROLES.has(req.user.role)) {
        throw new AppError('Действие доступно только персоналу', 403, 'FORBIDDEN');
      }
      const entry = await models.WaitingRoomEntry.findByPk(req.params.id);
      if (!entry) throw new AppError('Запись в очереди не найдена', 404, 'NOT_FOUND');
      await WaitingRoomController.assertStaffAccess(req, entry);
      if (!['waiting', 'called'].includes(entry.status)) {
        throw new AppError('Пациента уже нельзя вызвать в этом статусе', 409, 'INVALID_STATUS');
      }
      await entry.update({ status: 'called', calledAt: new Date(), calledBy: req.user.id });
      const position = await positionInQueue(plain(entry));
      res.json({ success: true, data: serializeEntry(entry, position) });
    } catch (error) {
      next(error);
    }
  }

  static async updateStatus(req, res, next) {
    try {
      const { status } = req.body || {};
      if (!['in_consultation', 'completed', 'cancelled'].includes(status)) {
        throw new AppError('Допустимые статусы: in_consultation, completed, cancelled', 400, 'VALIDATION_ERROR');
      }
      const entry = await models.WaitingRoomEntry.findByPk(req.params.id);
      if (!entry) throw new AppError('Запись в очереди не найдена', 404, 'NOT_FOUND');

      const isOwnerPatient = req.user.patientId && String(req.user.patientId) === String(entry.patientId);
      if (isOwnerPatient) {
        if (status !== 'cancelled' || entry.status === 'completed') {
          throw new AppError('Пациент может только отменить свою запись', 403, 'FORBIDDEN');
        }
      } else if (STAFF_ROLES.has(req.user.role)) {
        await WaitingRoomController.assertStaffAccess(req, entry);
      } else {
        throw new AppError('Нет доступа к записи очереди', 403, 'FORBIDDEN');
      }

      const updates = { status };
      if (status === 'completed') updates.completedAt = new Date();
      if (status === 'in_consultation' && !entry.calledAt) {
        updates.calledAt = new Date();
        updates.calledBy = req.user.id;
      }
      await entry.update(updates);
      const position = ACTIVE_STATUSES.includes(status) ? await positionInQueue(plain(entry)) : null;
      res.json({ success: true, data: serializeEntry(entry, position) });
    } catch (error) {
      next(error);
    }
  }

  static async assertStaffAccess(req, entry) {
    if (req.user.role === 'system_admin') return;
    if (req.user.role === 'doctor' && req.user.doctorId && String(entry.doctorId) === String(req.user.doctorId)) return;
    if (req.user.role === 'clinic_admin' && req.user.clinicId && String(entry.clinicId) === String(req.user.clinicId)) return;
    throw new AppError('Нет доступа к записи очереди', 403, 'FORBIDDEN');
  }
}

module.exports = WaitingRoomController;
