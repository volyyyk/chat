/**
 * Doctor specialty rules shared by the signup form, the review screen and the
 * tests. Pure functions only: no React, no fetch, so the rules can be checked
 * without a DOM.
 *
 * The catalogue values match `category` in server/src/validators/auth.js.
 * "other" is not a specialty: it means the doctor types their own title, which
 * the server stores on the profile as `customSpecialty`.
 */

export const CUSTOM_SPECIALTY_MAX = 100;
export const CUSTOM_SPECIALTY_MIN = 2;

export const SPECIALTIES = [
  { value: 'therapist', label: 'Терапевт' },
  { value: 'cardiologist', label: 'Кардиолог' },
  { value: 'neurologist', label: 'Невролог' },
  { value: 'pediatrician', label: 'Педиатр' },
  { value: 'endocrinologist', label: 'Эндокринолог' },
  { value: 'gynecologist', label: 'Гинеколог' },
  { value: 'urologist', label: 'Уролог' },
  { value: 'surgeon', label: 'Хирург' },
  { value: 'ophthalmologist', label: 'Офтальмолог' },
  { value: 'dermatologist', label: 'Дерматолог' },
  { value: 'other', label: 'Другое' },
];

export const CUSTOM_SPECIALTY_LABEL = 'Укажите вашу профессию или специальность';
export const CUSTOM_SPECIALTY_PLACEHOLDER = 'Например: медицинский физик, клинический фармаколог';

/** True when the free-text field must be shown and filled. */
export const needsCustomSpecialty = (category) => category === 'other';

/**
 * Validates the free-text specialty. Returns the trimmed value so the caller
 * never sends surrounding spaces, and a message for the field itself.
 */
export function validateCustomSpecialty(raw) {
  const value = typeof raw === 'string' ? raw.trim() : '';
  if (value.length === 0) {
    return { ok: false, value: '', error: 'Укажите вашу профессию или специальность' };
  }
  if (value.length < CUSTOM_SPECIALTY_MIN) {
    return { ok: false, value, error: `Слишком коротко — минимум ${CUSTOM_SPECIALTY_MIN} символа` };
  }
  if (value.length > CUSTOM_SPECIALTY_MAX) {
    return {
      ok: false,
      value,
      error: `Слишком длинно — не более ${CUSTOM_SPECIALTY_MAX} символов`,
    };
  }
  return { ok: true, value, error: '' };
}

/**
 * What the doctor is called in lists, review queues and invitations.
 * A doctor who chose "other" is shown by the title they typed, never by the
 * bare word "Другое".
 */
export function specialtyLabel(category, customSpecialty) {
  if (needsCustomSpecialty(category)) {
    const { ok, value } = validateCustomSpecialty(customSpecialty);
    return ok ? value : 'Специальность не указана';
  }
  const found = SPECIALTIES.find((item) => item.value === category);
  return found ? found.label : 'Специальность не указана';
}

/**
 * The body sent to POST /api/auth/register for a doctor. Keeping this in one
 * place means the hidden field can never leak into the request for a listed
 * specialty, and "other" can never be sent empty.
 */
export function buildDoctorRegistration(form) {
  const category = form.category;
  const custom = validateCustomSpecialty(form.customSpecialty);
  if (needsCustomSpecialty(category) && !custom.ok) {
    return { ok: false, field: 'customSpecialty', error: custom.error };
  }
  return {
    ok: true,
    body: {
      role: 'doctor',
      email: String(form.email || '').trim(),
      clinicCode: String(form.clinicCode || '').trim().toUpperCase(),
      firstName: String(form.firstName || '').trim(),
      lastName: String(form.lastName || '').trim(),
      middleName: String(form.middleName || '').trim() || undefined,
      category,
      // Only meaningful for "other"; the server nulls it otherwise.
      customSpecialty: needsCustomSpecialty(category) ? custom.value : undefined,
      jurisdiction: form.jurisdiction,
      consentGiven: true,
    },
  };
}
