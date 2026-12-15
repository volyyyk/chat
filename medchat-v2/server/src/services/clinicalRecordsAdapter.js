'use strict';

/**
 * Clinical records adapter: the one place where an external clinic system
 * (МИС / booking service) turns a schedule entry into a Loomed invitation.
 *
 * No specific MIS is wired here on purpose — each integration needs its own
 * contract and approval. This module defines the interface they must
 * implement and the data discipline that is enforced regardless of vendor:
 *
 * - the adapter returns only `doctorId`, an opaque `externalRecordId`, an
 *   optional `appointmentId` and a TTL — nothing that describes the patient;
 * - anything resembling personal or medical data (name, phone, e-mail,
 *   diagnosis, record text) is dropped, not stored: Loomed needs a chat
 *   context, not a copy of the medical record;
 * - unknown fields are dropped as well, so a vendor cannot smuggle data
 *   into the invite row through a typo.
 *
 * Registering a vendor adapter: `registerAdapter('vendor', fn)` where fn
 * receives the vendor payload and returns one of the shapes above. The
 * `manual` adapter (the default) accepts an already-normalized payload.
 */

const { AppError } = require('../middleware/errorHandler');

// Everything here is deliberately *not* stored. Presence of these keys in a
// vendor payload is tolerated (they are dropped), so a vendor cannot break
// integration by sending a fuller record than needed.
const PERSONAL_OR_MEDICAL_KEYS = [
  'patientName',
  'patientFullName',
  'firstname',
  'lastname',
  'surname',
  'fullname',
  'phone',
  'email',
  'birthdate',
  'dob',
  'snils',
  'oms',
  'passport',
  'diagnosis',
  'diagnoses',
  'complaints',
  'anamnesis',
  'recordText',
  'medicalRecord',
  'notes',
];

const ALLOWED_KEYS = ['doctorId', 'appointmentId', 'externalRecordId', 'expiresInDays', 'slotStartsAt'];

function pick(source, keys) {
  const out = {};
  if (!source || typeof source !== 'object') return out;
  for (const key of keys) {
    if (source[key] !== undefined && source[key] !== null && source[key] !== '') {
      out[key] = source[key];
    }
  }
  return out;
}

function droppedKeys(source) {
  if (!source || typeof source !== 'object') return [];
  const lowerDrop = PERSONAL_OR_MEDICAL_KEYS.map((k) => k.toLowerCase());
  return Object.keys(source).filter((key) => lowerDrop.includes(key.toLowerCase()));
}

/**
 * Normalize one schedule entry from a clinic system.
 *
 * @param {object} payload vendor payload
 * @param {object} [options]
 * @param {string} [options.clinicId] clinic the record belongs to (server side)
 * @returns {{request: object, dropped: string[]}}
 */
function normalizeRecord(payload, options) {
  const opts = options || {};
  const body = payload && typeof payload === 'object' ? payload : {};
  const request = pick(body, ALLOWED_KEYS);

  if (!request.doctorId) {
    throw new AppError('У записи не указан врач', 400, 'VALIDATION_ERROR');
  }
  if (!opts.clinicId) {
    throw new AppError('Не указана клиника для записи', 400, 'VALIDATION_ERROR');
  }
  if (request.externalRecordId && String(request.externalRecordId).length > 128) {
    throw new AppError('Идентификатор записи во внешней системе слишком длинный', 400, 'VALIDATION_ERROR');
  }

  return {
    request: {
      ...request,
      clinicId: opts.clinicId,
      source: 'mis_import',
    },
    dropped: droppedKeys(body),
  };
}

const adapters = new Map();

function registerAdapter(name, fn) {
  if (!name || typeof fn !== 'function') {
    throw new AppError('Некорректный адаптер клинической системы', 400, 'VALIDATION_ERROR');
  }
  adapters.set(String(name), fn);
  return adapters.get(String(name));
}

function listAdapters() {
  return Array.from(adapters.keys());
}

/**
 * Run a vendor adapter and re-normalize its output, so a vendor that returns
 * extra fields still cannot write them into the invite.
 */
async function adapterRequest(adapterName, payload, options) {
  const name = adapterName || 'manual';
  const fn = adapters.get(name) || adapters.get('manual');
  if (!fn) {
    throw new AppError('Адаптер клинической системы не зарегистрирован', 400, 'VALIDATION_ERROR');
  }
  const raw = await fn(payload || {});
  const normalized = normalizeRecord(raw, options);
  return { ...normalized, adapter: name };
}

registerAdapter('manual', (payload) => payload);

module.exports = {
  ALLOWED_KEYS,
  PERSONAL_OR_MEDICAL_KEYS,
  normalizeRecord,
  registerAdapter,
  listAdapters,
  adapterRequest,
};
