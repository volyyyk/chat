/**
 * Doctor registration: clinic code + email + password + name + specialty
 */
import React, { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';

const SPECIALTIES = [
  'Терапевт', 'Кардиолог', 'Невролог', 'Педиатр', 'Эндокринолог',
  'Гинеколог', 'Уролог', 'Хирург', 'Офтальмолог', 'Дерматолог',
];

const RegisterPage = () => {
  const { registerDoctor } = useAuth();
  const navigate = useNavigate();
  const [form, setForm] = useState({
    clinicCode: '', email: '', password: '', confirmPassword: '',
    firstName: '', lastName: '', middleName: '', specialty: SPECIALTIES[0],
  });
  const [ownSpecialty, setOwnSpecialty] = useState('');
  const [ownMode, setOwnMode] = useState(false);
  const [error, setError] = useState('');
  const [isLoading, setIsLoading] = useState(false);
  const [done, setDone] = useState(false);

  const set = (field) => (e) => setForm({ ...form, [field]: e.target.value });

  const handleSubmit = async (e) => {
    e.preventDefault();
    setError('');
    if (form.password.length < 8) {
      setError('Пароль должен быть не короче 8 символов');
      return;
    }
    if (form.password !== form.confirmPassword) {
      setError('Пароли не совпадают');
      return;
    }
    const specialty = ownMode ? ownSpecialty.trim() : form.specialty;
    if (ownMode && specialty.length < 2) {
      setError('Укажите свою специальность');
      return;
    }
    setIsLoading(true);
    try {
      await registerDoctor({
        clinicCode: form.clinicCode.trim(),
        email: form.email.trim(),
        password: form.password,
        firstName: form.firstName.trim(),
        lastName: form.lastName.trim(),
        middleName: form.middleName.trim(),
        specialty,
      });
      setDone(true);
    } catch (err) {
      setError(err.message || 'Не удалось зарегистрироваться');
    } finally {
      setIsLoading(false);
    }
  };

  if (done) {
    return (
      <div className="auth-page">
        <div className="auth-card auth-done">
          <div className="auth-done-mark" aria-hidden="true">✓</div>
          <h1>Заявка отправлена</h1>
          <p className="auth-subtitle">
            Аккаунт активируется после подтверждения администратором клиники.
          </p>
          <button className="btn btn-primary btn-block" type="button" onClick={() => navigate('/login')}>
            Перейти ко входу
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="auth-page">
      <form className="auth-card" onSubmit={handleSubmit}>
        <h1>MedChat</h1>
        <p className="auth-subtitle">Регистрация врача</p>

        {error && <div className="alert alert-error" role="alert">{error}</div>}

        <p className="form-hint">
          Аккаунт активируется после подтверждения администратором клиники.
        </p>

        <fieldset className="form-section">
          <legend>Клиника и доступ</legend>

          <label htmlFor="reg-clinicCode">Код клиники</label>
          <input id="reg-clinicCode" name="clinicCode" autoComplete="organization" value={form.clinicCode} onChange={set('clinicCode')} placeholder="CLN-8F2A1D" required />

          <label htmlFor="reg-email">Email</label>
          <input id="reg-email" name="email" type="email" autoComplete="username" value={form.email} onChange={set('email')} required />

          <label htmlFor="reg-password">Пароль</label>
          <input id="reg-password" name="password" type="password" autoComplete="new-password" value={form.password} onChange={set('password')} required />

          <label htmlFor="reg-confirmPassword">Подтвердите пароль</label>
          <input id="reg-confirmPassword" name="confirmPassword" type="password" autoComplete="new-password" value={form.confirmPassword} onChange={set('confirmPassword')} required />
        </fieldset>

        <fieldset className="form-section">
          <legend>О вас</legend>

          <div className="field-row">
            <div>
              <label htmlFor="reg-lastName">Фамилия</label>
              <input id="reg-lastName" name="lastName" autoComplete="family-name" value={form.lastName} onChange={set('lastName')} required />
            </div>
            <div>
              <label htmlFor="reg-firstName">Имя</label>
              <input id="reg-firstName" name="firstName" autoComplete="given-name" value={form.firstName} onChange={set('firstName')} required />
            </div>
          </div>

          <label htmlFor="reg-middleName">Отчество</label>
          <input id="reg-middleName" name="middleName" autoComplete="additional-name" value={form.middleName} onChange={set('middleName')} />

          <label htmlFor="reg-specialty">Специальность</label>
          <div className="segmented" role="group" aria-label="Специальность">
            <button
              type="button"
              className={ownMode ? 'segmented-item' : 'segmented-item active'}
              aria-pressed={!ownMode}
              onClick={() => setOwnMode(false)}
            >
              Из списка
            </button>
            <button
              type="button"
              className={ownMode ? 'segmented-item active' : 'segmented-item'}
              aria-pressed={ownMode}
              onClick={() => setOwnMode(true)}
            >
              Другая специальность
            </button>
          </div>

          {ownMode ? (
            <>
              <label htmlFor="reg-ownSpecialty">Своя специальность</label>
              <input
                id="reg-ownSpecialty"
                name="ownSpecialty"
                value={ownSpecialty}
                onChange={(e) => setOwnSpecialty(e.target.value)}
                placeholder="Например: Маммолог"
                maxLength={120}
                required
              />
            </>
          ) : (
            <select id="reg-specialty" name="specialty" value={form.specialty} onChange={set('specialty')}>
              {SPECIALTIES.map((s) => <option key={s} value={s}>{s}</option>)}
            </select>
          )}
        </fieldset>

        <button className="btn btn-primary btn-block" type="submit" disabled={isLoading}>
          {isLoading ? 'Отправка...' : 'Зарегистрироваться'}
        </button>

        <p className="auth-switch">
          Уже есть аккаунт? <Link to="/login">Войти</Link>
        </p>
      </form>
    </div>
  );
};

export default RegisterPage;
