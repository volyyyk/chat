'use strict';

/**
 * Partner API authentication. Requests carry a platform API key
 * (`lmk_...`) in the X-API-Key header or as a Bearer token. The key is
 * verified against its stored SHA-256 hash, then the owning user is loaded
 * and req.user is shaped like the session middleware does, so controllers
 * (including the FHIR export) work unchanged.
 */

const models = require('../models');
const { AppError } = require('../middleware/errorHandler');
const apiKeyService = require('../services/apiKeyService');

function extractRawKey(req) {
  const header = req.headers['x-api-key'];
  if (typeof header === 'string' && header.trim()) return header.trim();
  const auth = req.headers['authorization'];
  if (typeof auth === 'string') {
    const match = /^Bearer\s+(.+)$/i.exec(auth.trim());
    if (match && match[1].trim()) return match[1].trim();
  }
  return null;
}

async function resolveOwner(req, key) {
  const owner = key.ownerUserId ? await models.User.findByPk(key.ownerUserId) : null;
  if (!owner) {
    throw new AppError('Владелец API-ключа не найден', 401, 'UNAUTHORIZED');
  }
  const plain = typeof owner.get === 'function' ? owner.get({ plain: true }) : owner;

  let doctorId = null;
  let patientId = null;
  if (plain.role === 'doctor' && models.Doctor) {
    const doctor = await models.Doctor.findOne({ where: { userId: plain.id }, attributes: ['id'] });
    doctorId = doctor ? doctor.id : null;
  } else if (plain.role === 'patient' && models.Patient) {
    const patient = await models.Patient.findOne({ where: { userId: plain.id }, attributes: ['id'] });
    patientId = patient ? patient.id : null;
  }

  req.user = {
    id: plain.id,
    email: plain.email,
    role: plain.role,
    doctorId,
    patientId,
    clinicId: plain.clinicId || null,
    apiKey: { id: key.id, name: key.name, scopes: key.scopes },
  };
}

function partnerAuth(requiredScope = 'read') {
  return async (req, res, next) => {
    try {
      const rawKey = extractRawKey(req);
      const key = await apiKeyService.verifyApiKey(models.ApiKey, rawKey, { requiredScope });
      await resolveOwner(req, key);
      next();
    } catch (error) {
      next(error);
    }
  };
}

module.exports = { partnerAuth };
