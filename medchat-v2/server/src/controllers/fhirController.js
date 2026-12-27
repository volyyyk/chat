'use strict';

/**
 * FHIR R4 export endpoints: CapabilityStatement and Patient/$everything.
 * Access uses the same rules as clinical data (patient own record, treating
 * doctor, clinic admin with an appointment, system admin) or a partner API
 * key that belongs to a treating doctor/clinic.
 */

const models = require('../models');
const { AppError } = require('../middleware/errorHandler');
const fhirService = require('../services/fhirService');
const { canAccessPatient } = require('../utils/patientAccess');

async function loadPatientBundle(patientId) {
  const patient = await models.Patient.findByPk(patientId);
  if (!patient) throw new AppError('Пациент не найден', 404, 'NOT_FOUND');
  const user = patient.userId ? await models.User.findByPk(patient.userId) : null;
  const appointments = await models.Appointment.findAll({
    where: { patientId },
    order: [['createdAt', 'DESC']],
    limit: 500,
  });
  const prescriptions = await models.EPrescription.findAll({
    where: { patientId },
    order: [['createdAt', 'DESC']],
    limit: 500,
  }).catch(() => []);
  const vitals = await models.Vital.findAll({
    where: { patientId },
    order: [['recordedAt', 'DESC']],
    limit: 1000,
  });
  return fhirService.buildPatientEverythingBundle({
    patient,
    user: user || {},
    appointments,
    prescriptions,
    vitals,
  });
}

class FhirController {
  static async metadata(req, res, next) {
    try {
      res.json({
        resourceType: 'CapabilityStatement',
        status: 'active',
        date: new Date().toISOString(),
        kind: 'instance',
        fhirVersion: '4.0.1',
        format: ['json'],
        software: { name: 'Loomed' },
        rest: [{
          mode: 'server',
          resource: [
            { type: 'Patient', interaction: [{ code: 'read' }], operation: [{ name: 'everything' }] },
            { type: 'Condition', interaction: [{ code: 'read' }] },
            { type: 'MedicationRequest', interaction: [{ code: 'read' }] },
            { type: 'Observation', interaction: [{ code: 'read' }] },
          ],
        }],
      });
    } catch (error) {
      next(error);
    }
  }

  static async patientEverything(req, res, next) {
    try {
      const patientId = req.params.id;
      if (!(await canAccessPatient(req.user, patientId))) {
        throw new AppError('Нет доступа к данным пациента', 403, 'FORBIDDEN');
      }
      const bundle = await loadPatientBundle(patientId);
      res.set('Content-Type', 'application/fhir+json; charset=utf-8');
      res.json(bundle);
    } catch (error) {
      next(error);
    }
  }
}

module.exports = FhirController;
module.exports.loadPatientBundle = loadPatientBundle;
