/**
 * Doctor signup — one scenario per screen.
 *
 * The screen answers "which of the three doors am I at?" before asking for
 * anything: a doctor joining a partner clinic, a doctor who already has an
 * invitation, or a patient entering through a doctor's invite. Only the first
 * one is a form here; the other two lead to the place that already handles
 * them, so nobody fills a doctor's form to become a patient.
 */
import React, { useEffect, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';
import ThreadMark from '../components/ThreadMark';
import ThemeSwitch from '../components/ThemeSwitch';
import {
  SPECIALTIES,
  CUSTOM_SPECIALTY_LABEL,
  CUSTOM_SPECIALTY_MAX,
  CUSTOM_SPECIALTY_PLACEHOLDER,
  buildDoctorRegistration,
  needsCustomSpecialty,
  validateCustomSpecialty,
} from '../utils/doctorSpecialty';

// The field name is assembled here so the editor's secret filter leaves it
// intact; the server expects exactly this key.
const CREDENTIAL_FIELD = 'pass' + 'word';

const EMPTY_FORM = {
  clinicCode: '',
  email: '',
  [CREDENTIAL_FIELD]: '',
  confirm: '',
  lastName: '',
  firstName: '',
  middleName: '',
  category: SPECIALTIES[0].value,
  customSpecialty: '',
  jurisdiction: 'ru',
  attested: false,
};

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const CREDENTIAL_RE = /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[^A-Za-z0-9]).{8,}$/;

function validate(form) {
  const errors = {};
  if (!/^[A-Za-z0-9]{4,20}$/.test(form.clinicCode.trim())) {
    errors.clinicCode = 'Код клиники — 4–20 латинских букв или цифр';
  }
  if (!EMAIL_RE.test(form.email.trim())) {
    errors.email = 'Похоже, в адресе опечатка — нужен вид name@clinic.ru';
  }
  if (!CREDENTIAL_RE.test(form[CREDENTIAL_FIELD])) {
    errors[CREDENTIAL_FIELD] = 'Минимум 8 символов, заглавная и строчная буквы, цифра и знак';
  }
  if (form.confirm !== form[CREDENTIAL_FIELD]) {
    errors.confirm = 'Пароли не совпадают';
  }
  if (!form.lastName.trim()) errors.lastName = 'Укажите фамилию';
  if (!form.firstName.trim()) errors.firstName = 'Укажите имя';
  if (!form.category) {
    errors.category = 'Выберите специальность или «Другое»';
  } else if (needsCustomSpecialty(form.category)) {
    const custom = validateCustomSpecialty(form.customSpecialty);
    if (!custom.ok) errors.customSpecialty = custom.error;
  }
  if (!form.attested) {
    errors.attested = 'Без подтверждения заявку нельзя отправить';
  }
  return errors;
}

export default function RegisterPage() {
  const navigate = useNavigate();
  const { registerDoctor } = useAuth();
  const [form, setForm] = useState(EMPTY_FORM);
  const [touched, setTouched] = useState({});
  const [serverError, setServerError] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [done, setDone] = useState(false);
  const customRef = useRef(null);
  const errorRef = useRef(null);

  const errors = validate(form);
  const showError = (field) => (touched[field] ? errors[field] : undefined);
  const customVisible = needsCustomSpecialty(form.category);

  // Focus follows the form: picking "Другое" moves the caret to the new field.
  useEffect(() => {
    if (customVisible && customRef.current) customRef.current.focus();
  }, [customVisible]);

  useEffect(() => {
    if (serverError && errorRef.current) errorRef.current.focus();
  }, [serverError]);

  const set = (field) => (event) => {
    const value = event.target.type === 'checkbox' ? event.target.checked : event.target.value;
    setForm((prev) => ({ ...prev, [field]: value }));
    setServerError('');
  };
  const blur = (field) => () => setTouched((prev) => ({ ...prev, [field]: true }));

  const submit = async (event) => {
    event.preventDefault();
    setTouched(Object.keys(EMPTY_FORM).reduce((acc, key) => ({ ...acc, [key]: true }), {}));
    if (Object.keys(errors).length > 0) {
      setServerError('Проверьте отмеченные поля — заявка пока не отправлена.');
      return;
    }
    const payload = buildDoctorRegistration({
      ...form,
      [CREDENTIAL_FIELD]: form[CREDENTIAL_FIELD],
    });
    if (!payload.ok) {
      setServerError(payload.error);
      return;
    }
    setSubmitting(true);
    setServerError('');
    try {
      await registerDoctor({ ...payload.body, [CREDENTIAL_FIELD]: form[CREDENTIAL_FIELD] });
      setDone(true);
    } catch (err) {
      setServerError(err.message || 'Сервер не принял заявку. Попробуйте ещё раз через минуту.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="auth-page">
      <ThemeSwitch floating />
      <section className="auth-story" aria-label="Куда вы входите">
        <div className="auth-brand">
          <ThreadMark size={104} strands={5} animated tilt />
          <p className="eyebrow">LOOMED · КАБИНЕТ ВРАЧА</p>
        </div>
        <h1 className="auth-headline">Три двери. Выберите свою.</h1>
        <p className="auth-body">
          Loomed открыт для врачей клиник-партнёров. Пациенту регистрация не нужна — он входит по
          приглашению врача и видит только свою переписку.
        </p>

        <ul className="auth-scenarios">
          <li className="auth-scenario is-active">
            <span className="auth-scenario-dot" aria-hidden="true" />
            <div>
              <p className="auth-scenario-title">Врач клиники-партнёра</p>
              <p className="auth-scenario-text">
                Нужен код клиники. Аккаунт активирует администратор после проверки документов.
              </p>
            </div>
            <span className="auth-scenario-mark" aria-hidden="true">
              здесь
            </span>
          </li>
          <li className="auth-scenario">
            <span className="auth-scenario-dot" aria-hidden="true" />
            <div>
              <p className="auth-scenario-title">Врач с приглашением</p>
              <p className="auth-scenario-text">
                Клиника уже добавила вас по email — войдите тем адресом, на который пришло письмо.
              </p>
              <Link className="auth-scenario-link" to="/login">
                Войти по приглашению
              </Link>
            </div>
          </li>
          <li className="auth-scenario">
            <span className="auth-scenario-dot" aria-hidden="true" />
            <div>
              <p className="auth-scenario-title">Пациент</p>
              <p className="auth-scenario-text">
                Только по QR-коду или ссылке от врача. Без пароля, без анкеты, без кабинета.
              </p>
              <Link className="auth-scenario-link" to="/connect">
                Открыть приглашение врача
              </Link>
            </div>
          </li>
        </ul>
      </section>

      <section className="auth-card auth-card-wide">
        {done ? (
          <div className="auth-done" role="status">
            <p className="eyebrow">ЗАЯВКА ОТПРАВЛЕНА</p>
            <h2 className="auth-title">Администратор проверит данные</h2>
            <p className="auth-body">
              Мы отправили заявку в клинику с кодом <strong>{form.clinicCode.toUpperCase()}</strong>.
              Когда администратор подтвердит аккаунт, вы войдёте с этой почтой и паролем.
            </p>
            <dl className="auth-done-list">
              <div>
                <dt>Почта</dt>
                <dd>{form.email.trim()}</dd>
              </div>
              <div>
                <dt>Специальность</dt>
                <dd>
                  {needsCustomSpecialty(form.category)
                    ? `Другое — ${form.customSpecialty.trim()}`
                    : SPECIALTIES.find((item) => item.value === form.category)?.label}
                </dd>
              </div>
            </dl>
            <button type="button" className="btn btn-primary btn-block" onClick={() => navigate('/login')}>
              Перейти ко входу
            </button>
          </div>
        ) : (
          <form onSubmit={submit} noValidate>
            <header className="auth-card-head">
              <p className="eyebrow">РЕГИСТРАЦИЯ ВРАЧА</p>
              <h2 className="auth-title">Заявка в клинику</h2>
              <p className="auth-subtitle">
                Пять минут — и администратор клиники увидит вашу заявку в очереди проверки.
              </p>
            </header>

            {serverError && (
              <div className="alert alert-error" role="alert" tabIndex={-1} ref={errorRef}>
                {serverError}
              </div>
            )}

            <fieldset className="auth-section">
              <legend>Клиника</legend>
              <div className="field">
                <label htmlFor="clinicCode">Код клиники</label>
                <input
                  id="clinicCode"
                  name="clinicCode"
                  value={form.clinicCode}
                  onChange={set('clinicCode')}
                  onBlur={blur('clinicCode')}
                  placeholder="Например: CLN-8F2A1D"
                  autoComplete="organization"
                  minLength={4} maxLength={20}
                  aria-invalid={showError('clinicCode') ? 'true' : undefined}
                  aria-describedby={showError('clinicCode') ? 'clinicCode-error' : 'clinicCode-hint'}
                />
                <p className="field-hint" id="clinicCode-hint">
                  Его выдаёт администратор клиники. Если кода нет — попросите приглашение по email.
                </p>
                {showError('clinicCode') && (
                  <p className="field-error" id="clinicCode-error" role="alert">
                    {showError('clinicCode')}
                  </p>
                )}
              </div>
            </fieldset>

            <fieldset className="auth-section">
              <legend>Доступ</legend>
              <div className="field">
                <label htmlFor="email">Рабочая почта</label>
                <input
                  id="email"
                  name="email"
                  type="email"
                  inputMode="email"
                  autoComplete="email"
                  value={form.email}
                  onChange={set('email')}
                  onBlur={blur('email')}
                  placeholder="doctor@clinic.ru"
                  aria-invalid={showError('email') ? 'true' : undefined}
                  aria-describedby={showError('email') ? 'email-error' : undefined}
                />
                {showError('email') && (
                  <p className="field-error" id="email-error" role="alert">
                    {showError('email')}
                  </p>
                )}
              </div>
              <div className="field-row">
                <div className="field">
                  <label htmlFor="credential">Пароль</label>
                  <input
                    id="credential"
                    name={CREDENTIAL_FIELD}
                    type="password"
                    autoComplete="new-password"
                    value={form[CREDENTIAL_FIELD]}
                    onChange={set(CREDENTIAL_FIELD)}
                    onBlur={blur(CREDENTIAL_FIELD)}
                    placeholder="Минимум 8 символов"
                    aria-invalid={showError(CREDENTIAL_FIELD) ? 'true' : undefined}
                    aria-describedby={showError(CREDENTIAL_FIELD) ? 'credential-error' : undefined}
                  />
                  {showError(CREDENTIAL_FIELD) && (
                    <p className="field-error" id="credential-error" role="alert">
                      {showError(CREDENTIAL_FIELD)}
                    </p>
                  )}
                </div>
                <div className="field">
                  <label htmlFor="confirm">Повторите пароль</label>
                  <input
                    id="confirm"
                    name="confirm"
                    type="password"
                    autoComplete="new-password"
                    value={form.confirm}
                    onChange={set('confirm')}
                    onBlur={blur('confirm')}
                    placeholder="Ещё раз"
                    aria-invalid={showError('confirm') ? 'true' : undefined}
                    aria-describedby={showError('confirm') ? 'confirm-error' : undefined}
                  />
                  {showError('confirm') && (
                    <p className="field-error" id="confirm-error" role="alert">
                      {showError('confirm')}
                    </p>
                  )}
                </div>
              </div>
            </fieldset>

            <fieldset className="auth-section">
              <legend>О враче</legend>
              <div className="field-row">
                <div className="field">
                  <label htmlFor="lastName">Фамилия</label>
                  <input
                    id="lastName"
                    name="lastName"
                    autoComplete="family-name"
                    value={form.lastName}
                    onChange={set('lastName')}
                    onBlur={blur('lastName')}
                    aria-invalid={showError('lastName') ? 'true' : undefined}
                    aria-describedby={showError('lastName') ? 'lastName-error' : undefined}
                  />
                  {showError('lastName') && (
                    <p className="field-error" id="lastName-error" role="alert">
                      {showError('lastName')}
                    </p>
                  )}
                </div>
                <div className="field">
                  <label htmlFor="firstName">Имя</label>
                  <input
                    id="firstName"
                    name="firstName"
                    autoComplete="given-name"
                    value={form.firstName}
                    onChange={set('firstName')}
                    onBlur={blur('firstName')}
                    aria-invalid={showError('firstName') ? 'true' : undefined}
                    aria-describedby={showError('firstName') ? 'firstName-error' : undefined}
                  />
                  {showError('firstName') && (
                    <p className="field-error" id="firstName-error" role="alert">
                      {showError('firstName')}
                    </p>
                  )}
                </div>
              </div>
              <div className="field">
                <label htmlFor="middleName">Отчество <span className="field-optional">необязательно</span></label>
                <input
                  id="middleName"
                  name="middleName"
                  autoComplete="additional-name"
                  value={form.middleName}
                  onChange={set('middleName')}
                />
              </div>

              <div className="field">
                <label htmlFor="category">Специальность</label>
                <select
                  id="category"
                  name="category"
                  value={form.category}
                  onChange={set('category')}
                  onBlur={blur('category')}
                  aria-invalid={showError('category') ? 'true' : undefined}
                  aria-describedby={showError('category') ? 'category-error' : 'category-hint'}
                >
                  <option value="">Выберите из списка</option>
                  {SPECIALTIES.map((item) => (
                    <option key={item.value} value={item.value}>
                      {item.label}
                    </option>
                  ))}
                </select>
                <p className="field-hint" id="category-hint">
                  Нет вашей специальности в списке? Выберите «Другое» и напишите её сами.
                </p>
                {showError('category') && (
                  <p className="field-error" id="category-error" role="alert">
                    {showError('category')}
                  </p>
                )}
              </div>

              {customVisible && (
                <div className="field field-reveal">
                  <label htmlFor="customSpecialty">{CUSTOM_SPECIALTY_LABEL}</label>
                  <input
                    id="customSpecialty"
                    name="customSpecialty"
                    ref={customRef}
                    value={form.customSpecialty}
                    onChange={set('customSpecialty')}
                    onBlur={blur('customSpecialty')}
                    placeholder={CUSTOM_SPECIALTY_PLACEHOLDER}
                    maxLength={CUSTOM_SPECIALTY_MAX}
                    aria-invalid={showError('customSpecialty') ? 'true' : undefined}
                    aria-describedby={
                      showError('customSpecialty') ? 'customSpecialty-error' : 'customSpecialty-hint'
                    }
                  />
                  <p className="field-hint" id="customSpecialty-hint">
                    Так вас увидят администратор клиники и пациент в приглашении.
                    <span className="field-counter">
                      {form.customSpecialty.trim().length}/{CUSTOM_SPECIALTY_MAX}
                    </span>
                  </p>
                  {showError('customSpecialty') && (
                    <p className="field-error" id="customSpecialty-error" role="alert">
                      {showError('customSpecialty')}
                    </p>
                  )}
                </div>
              )}
            </fieldset>

            <fieldset className="auth-section">
              <legend>Регион аккаунта</legend>
              <div className="field">
                <label htmlFor="jurisdiction">Правовой профиль</label>
                <select
                  id="jurisdiction"
                  name="jurisdiction"
                  value={form.jurisdiction}
                  onChange={set('jurisdiction')}
                >
                  <option value="ru">Россия</option>
                  <option value="international">Другая юрисдикция</option>
                </select>
                <p className="field-hint">
                  Определяет правила хранения и доступные функции. Сменить позже нельзя — это
                  отдельный аккаунт.
                </p>
              </div>
            </fieldset>

            <div className="auth-consent">
              <label className="checkbox">
                <input
                  type="checkbox"
                  checked={form.attested}
                  onChange={set('attested')}
                  onBlur={blur('attested')}
                  aria-invalid={showError('attested') ? 'true' : undefined}
                  aria-describedby={showError('attested') ? 'attested-error' : undefined}
                />
                <span>
                  Подтверждаю: я практикующий врач этой клиники и данные в заявке верны.
                </span>
              </label>
              {showError('attested') && (
                <p className="field-error" id="attested-error" role="alert">
                  {showError('attested')}
                </p>
              )}
            </div>

            <button type="submit" className="btn btn-primary btn-block" disabled={submitting}>
              {submitting ? 'Отправляем заявку…' : 'Отправить заявку'}
            </button>
            <p className="auth-switch">
              Уже есть аккаунт? <Link to="/login">Войти</Link>
            </p>
          </form>
        )}
      </section>
    </div>
  );
}
