'use strict';

const models = require('../models');

/**
 * Authorization helper: can this user read clinical data of this patient?
 * Patient — own record only; doctor / clinic admin — patients with at least
 * one appointment in their practice/clinic; system admin — any.
 */
async function canAccessPatient(user, patientId) {
  if (!user || !patientId) return false;
  if (user.role === 'system_admin') return true;
  if (user.patientId && String(user.patientId) === String(patientId)) return true;
  if (user.doctorId) {
    const appt = await models.Appointment.findOne({
      where: { doctorId: user.doctorId, patientId },
      attributes: ['id'],
    });
    if (appt) return true;
  }
  if (user.role === 'clinic_admin' && user.clinicId) {
    const appt = await models.Appointment.findOne({
      where: { clinicId: user.clinicId, patientId },
      attributes: ['id'],
    });
    if (appt) return true;
  }
  return false;
}

module.exports = { canAccessPatient };
