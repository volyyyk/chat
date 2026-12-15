/**
 * Doctor specialty contract ("Другое" in the signup form).
 *
 * The form must never send "other" without a title, never leak a hidden title
 * for a listed specialty, and never lose what the doctor typed when they switch
 * back and forth between the list and "Другое".
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  CUSTOM_SPECIALTY_MAX,
  SPECIALTIES,
  buildDoctorRegistration,
  needsCustomSpecialty,
  specialtyLabel,
  validateCustomSpecialty,
} from '../src/utils/doctorSpecialty.js';

const baseForm = {
  email: ' doctor@clinic.ru ',
  clinicCode: 'cln-8f2a1d',
  firstName: ' Пётр ',
  lastName: 'Хирургов',
  middleName: '',
  jurisdiction: 'ru',
};

test('a listed specialty needs no free text and sends none', () => {
  assert.equal(needsCustomSpecialty('cardiologist'), false);
  const { ok, body } = buildDoctorRegistration({
    ...baseForm,
    category: 'cardiologist',
    // Text left over from an earlier "Другое" choice must not be sent.
    customSpecialty: 'медицинский физик',
  });
  assert.equal(ok, true);
  assert.equal(body.category, 'cardiologist');
  assert.equal(body.customSpecialty, undefined);
  assert.equal(body.clinicCode, 'CLN-8F2A1D');
  assert.equal(body.email, 'doctor@clinic.ru');
  assert.equal(body.firstName, 'Пётр');
  assert.equal(body.role, 'doctor');
});

test('"other" without text is refused before the request is made', () => {
  const result = buildDoctorRegistration({ ...baseForm, category: 'other', customSpecialty: '' });
  assert.equal(result.ok, false);
  assert.equal(result.field, 'customSpecialty');
  assert.match(result.error, /Укажите вашу профессию/);
});

test('"other" with spaces only is refused', () => {
  const result = buildDoctorRegistration({ ...baseForm, category: 'other', customSpecialty: '    ' });
  assert.equal(result.ok, false);
  assert.equal(validateCustomSpecialty('    ').ok, false);
});

test('"other" with a real title is trimmed and sent', () => {
  const result = buildDoctorRegistration({
    ...baseForm,
    category: 'other',
    customSpecialty: '  клинический фармаколог  ',
  });
  assert.equal(result.ok, true);
  assert.equal(result.body.category, 'other');
  assert.equal(result.body.customSpecialty, 'клинический фармаколог');
});

test('a title over the limit is refused, one at the limit passes', () => {
  assert.equal(validateCustomSpecialty('к'.repeat(CUSTOM_SPECIALTY_MAX)).ok, true);
  const tooLong = validateCustomSpecialty('к'.repeat(CUSTOM_SPECIALTY_MAX + 1));
  assert.equal(tooLong.ok, false);
  assert.match(tooLong.error, /не более/);
  assert.equal(buildDoctorRegistration({
    ...baseForm,
    category: 'other',
    customSpecialty: 'к'.repeat(CUSTOM_SPECIALTY_MAX + 1),
  }).ok, false);
});

test('a single character is too short', () => {
  assert.equal(validateCustomSpecialty('к').ok, false);
  assert.equal(validateCustomSpecialty('кк').ok, true);
});

test('switching between the list and "Другое" keeps what was typed', () => {
  // The screen holds one form object; switching only changes `category`, so the
  // text survives and is used again when "Другое" comes back.
  const typed = { ...baseForm, category: 'other', customSpecialty: 'медицинский физик' };
  const switchedAway = { ...typed, category: 'therapist' };
  const switchedBack = { ...switchedAway, category: 'other' };

  assert.equal(buildDoctorRegistration(switchedAway).body.customSpecialty, undefined);
  assert.equal(switchedBack.customSpecialty, 'медицинский физик');
  assert.equal(buildDoctorRegistration(switchedBack).body.customSpecialty, 'медицинский физик');
});

test('the label shown to reviewers and patients is the typed title, not "Другое"', () => {
  assert.equal(specialtyLabel('other', 'медицинский физик'), 'медицинский физик');
  assert.equal(specialtyLabel('cardiologist'), 'Кардиолог');
  assert.equal(specialtyLabel('other', ''), 'Специальность не указана');
  assert.equal(specialtyLabel('', ''), 'Специальность не указана');
});

test('every catalogue value is offered once, and "other" is last', () => {
  const values = SPECIALTIES.map((item) => item.value);
  assert.equal(new Set(values).size, values.length);
  assert.equal(values[values.length - 1], 'other');
  assert.ok(values.includes('cardiologist'));
});
