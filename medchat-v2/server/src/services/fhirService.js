'use strict';

/**
 * FHIR R4 mapping for Loomed clinical data.
 * Builds standalone resources and a Patient/$everything-style collection
 * bundle: Patient, Condition (appointments with diagnosis), MedicationRequest
 * (e-prescriptions) and Observation (RPM vitals).
 */

const LOINC = Object.freeze({
  heart_rate: { code: '8867-4', display: 'Heart rate' },
  blood_pressure: { code: '85354-9', display: 'Blood pressure panel' },
  oxygen_saturation: { code: '2708-6', display: 'Oxygen saturation in Arterial blood' },
  temperature: { code: '8310-5', display: 'Body temperature' },
  glucose: { code: '2339-0', display: 'Glucose [Mass/volume] in Blood' },
  weight: { code: '29463-7', display: 'Body weight' },
  steps: { code: '55423-8', display: 'Number of steps in unspecified time Pedometer' },
  sleep_minutes: { code: '93832-4', display: 'Sleep duration' },
  respiratory_rate: { code: '9279-1', display: 'Respiratory rate' },
});

function isoDate(value) {
  if (!value) return null;
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return null;
  return d.toISOString().slice(0, 10);
}

function isoDateTime(value) {
  if (!value) return null;
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return null;
  return d.toISOString();
}

function plain(instance) {
  if (!instance) return {};
  return typeof instance.get === 'function' ? instance.get({ plain: true }) : instance;
}

function genderToFhir(gender) {
  const g = String(gender || '').toLowerCase();
  if (g === 'male' || g === 'м' || g === 'm') return 'male';
  if (g === 'female' || g === 'ж' || g === 'f') return 'female';
  if (g === 'other') return 'other';
  return 'unknown';
}

function patientToFhir(patientInput, userInput) {
  const patient = plain(patientInput);
  const user = plain(userInput);
  const resource = {
    resourceType: 'Patient',
    id: patient.id,
    identifier: [],
    active: patient.status ? patient.status === 'active' : true,
  };
  if (patient.patientNumber) {
    resource.identifier.push({ system: 'urn:loomed:patient-number', value: String(patient.patientNumber) });
  }
  if (patient.insurancePolicyNumber) {
    resource.identifier.push({ system: 'urn:loomed:insurance-policy', value: String(patient.insurancePolicyNumber) });
  }
  const family = user.lastName || null;
  const given = [user.firstName, user.middleName].filter(Boolean);
  const nameText = [user.lastName, user.firstName, user.middleName].filter(Boolean).join(' ') || user.fullName || 'Пациент';
  resource.name = [{ text: nameText, ...(family ? { family } : {}), ...(given.length ? { given } : {}) }];
  resource.gender = genderToFhir(patient.gender);
  const birthDate = isoDate(patient.dateOfBirth);
  if (birthDate) resource.birthDate = birthDate;
  if (user.phone || user.email) {
    resource.telecom = [];
    if (user.phone) resource.telecom.push({ system: 'phone', value: String(user.phone) });
    if (user.email) resource.telecom.push({ system: 'email', value: String(user.email) });
  }
  const extensions = [];
  const allergies = Array.isArray(patient.allergies)
    ? patient.allergies
    : (typeof patient.allergies === 'string' && patient.allergies.trim() ? [patient.allergies] : []);
  for (const allergy of allergies.slice(0, 30)) {
    if (!allergy) continue;
    extensions.push({
      url: 'http://hl7.org/fhir/StructureDefinition/patient-allergy',
      valueString: String(allergy).slice(0, 300),
    });
  }
  if (patient.bloodType) {
    extensions.push({ url: 'urn:loomed:blood-type', valueString: String(patient.bloodType) });
  }
  if (extensions.length) resource.extension = extensions;
  resource.text = {
    status: 'generated',
    div: `<div xmlns="http://www.w3.org/1999/xhtml">${nameText.replace(/[<>&]/g, '')}</div>`,
  };
  return resource;
}

function conditionFromAppointment(appointmentInput, patientId) {
  const appt = plain(appointmentInput);
  if (!appt || !appt.diagnosis) return null;
  return {
    resourceType: 'Condition',
    id: `appointment-${appt.id}`,
    subject: { reference: `Patient/${patientId || appt.patientId}` },
    clinicalStatus: { coding: [{ system: 'http://terminology.hl7.org/CodeSystem/condition-clinical', code: 'active' }] },
    category: [{ coding: [{ system: 'http://terminology.hl7.org/CodeSystem/condition-category', code: 'encounter-diagnosis' }] }],
    code: { text: String(appt.diagnosis).slice(0, 500) },
    recordedDate: isoDateTime(appt.completedAt || appt.startTime || appt.createdAt),
    encounter: { reference: `Appointment/${appt.id}` },
  };
}

function medicationRequestFromPrescription(prescriptionInput, patientId) {
  const rx = plain(prescriptionInput);
  if (!rx) return null;
  const meds = Array.isArray(rx.medications) ? rx.medications : [];
  const medText = meds
    .map((m) => {
      if (typeof m === 'string') return m;
      if (!m || typeof m !== 'object') return '';
      const parts = [m.name, m.dose, m.frequency, m.duration ? `курс ${m.duration}` : null].filter(Boolean);
      return parts.join(' ');
    })
    .filter(Boolean)
    .join('; ');
  const statusMap = { draft: 'draft', active: 'active', cancelled: 'stopped', expired: 'stopped', fulfilled: 'completed' };
  const resource = {
    resourceType: 'MedicationRequest',
    id: rx.id,
    status: statusMap[rx.status] || 'active',
    intent: rx.status === 'draft' ? 'proposal' : 'order',
    subject: { reference: `Patient/${patientId || rx.patientId}` },
    authoredOn: isoDateTime(rx.createdAt),
    requester: rx.doctorId ? { reference: `Practitioner/${rx.doctorId}` } : undefined,
    medicationCodeableConcept: {
      text: String(rx.title || medText || rx.type || 'Назначение').slice(0, 500),
    },
  };
  const dosageParts = [rx.dosage, rx.instructions, rx.description].filter(Boolean).join(' ');
  if (dosageParts) {
    resource.dosageInstruction = [{ text: String(dosageParts).slice(0, 500) }];
  }
  if (rx.notes) {
    resource.note = [{ text: String(rx.notes).slice(0, 500) }];
  }
  if (rx.validUntil) {
    resource.dispenseRequest = { validityPeriod: { end: isoDateTime(rx.validUntil) } };
  }
  return resource;
}

function observationFromVital(vitalInput, patientId) {
  const vital = plain(vitalInput);
  const loinc = LOINC[vital.type];
  if (!loinc) return null;
  const resource = {
    resourceType: 'Observation',
    id: vital.id,
    status: 'final',
    category: [{
      coding: [{
        system: 'http://terminology.hl7.org/CodeSystem/observation-category',
        code: 'vital-signs',
        display: 'Vital Signs',
      }],
    }],
    code: {
      coding: [{
        system: 'http://loinc.org',
        code: loinc.code,
        display: loinc.display,
      }],
      text: loinc.display,
    },
    subject: { reference: `Patient/${patientId || vital.patientId}` },
    effectiveDateTime: isoDateTime(vital.recordedAt || vital.createdAt),
  };

  if (vital.type === 'blood_pressure') {
    resource.component = [
      {
        code: {
          coding: [{ system: 'http://loinc.org', code: '8480-6', display: 'Systolic blood pressure' }],
        },
        valueQuantity: { value: Number(vital.value), unit: 'mmHg', system: 'http://unitsofmeasure.org', code: 'mm[Hg]' },
      },
      {
        code: {
          coding: [{ system: 'http://loinc.org', code: '8462-4', display: 'Diastolic blood pressure' }],
        },
        valueQuantity: {
          value: vital.secondaryValue === null || vital.secondaryValue === undefined ? null : Number(vital.secondaryValue),
          unit: 'mmHg',
          system: 'http://unitsofmeasure.org',
          code: 'mm[Hg]',
        },
      },
    ];
  } else {
    resource.valueQuantity = {
      value: Number(vital.value),
      unit: vital.unit || undefined,
      system: 'http://unitsofmeasure.org',
    };
  }
  if (vital.flag && vital.flag !== 'normal') {
    resource.interpretation = [{
      coding: [{
        system: 'http://terminology.hl7.org/CodeSystem/v3-ObservationInterpretation',
        code: vital.flag === 'critical' ? 'AA' : (vital.flag === 'low' ? 'L' : 'H'),
      }],
    }];
  }
  return resource;
}

function buildPatientEverythingBundle({ patient, user, appointments = [], prescriptions = [], vitals = [], generatedAt = new Date() } = {}) {
  const patientResource = patientToFhir(patient, user);
  const patientId = patientResource.id;
  const entries = [{ resource: patientResource }];

  for (const appt of appointments) {
    const condition = conditionFromAppointment(appt, patientId);
    if (condition) entries.push({ resource: condition });
  }
  for (const rx of prescriptions) {
    const med = medicationRequestFromPrescription(rx, patientId);
    if (med) entries.push({ resource: med });
  }
  for (const vital of vitals) {
    const obs = observationFromVital(vital, patientId);
    if (obs) entries.push({ resource: obs });
  }

  return {
    resourceType: 'Bundle',
    type: 'collection',
    id: `loomed-patient-${patientId}`,
    timestamp: new Date(generatedAt).toISOString(),
    total: entries.length,
    entry: entries,
  };
}

module.exports = {
  LOINC,
  patientToFhir,
  conditionFromAppointment,
  medicationRequestFromPrescription,
  observationFromVital,
  buildPatientEverythingBundle,
};
