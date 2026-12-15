/**
 * Doctor registration: clinic code + email + password + name + specialty
 */
import React, { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';
import ThemeSwitch from '../components/ThemeSwitch';
import ThreadMark from '../components/ThreadMark';

const SPECIALTIES = [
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

const RegisterPage = () => {
  const { registerDoctor } = useAuth();
  const navigate = useNavigate();
  const [form, setForm] = useState({
    clinicCode: '', email: '', password: '', confirmPassword: '',
    firstName: '', lastName: '', middleName: '', category: SPECIALTIES[0].value, customSpecialty: '',
    jurisdiction: 'ru',
  });
  const [error, setError] = useState('');
  const [isLoading, setIsLoading] = useState(false);

  const set = (field) => (e) => setForm((current) => ({ ...current, [field]: e.target.value }));

  const handleSubmit = async (e) => {
    e.preventDefault();
    setError('');
    if (!/^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[^A-Za-z0-9]).{8,}$/.test(form.password)) {
      setError('Пароль: минимум 8 символов, заглавная и строчная буквы, цифра и спецсимвол.');
      return;
    }
    if (form.password !== form.confirmPassword) {
      setError('Пароли не совпадают');
      return;
    }
    setIsLoading(true);
    try {
      await registerDoctor(form);
      alert('Регистрация отправлена. Аккаунт будет активирован после подтверждения администратором клиники.');
      navigate('/login');
    } catch (err) {
      setError(err.message || 'Не удалось зарегистрироваться');
    } finally {
      setIsLoading(false);
    }
  };

  return (
    <div className="auth-page">
      <ThemeSwitch floating />
      <form className="auth-card" onSubmit={handleSubmit}>
        <div className="auth-brand">
          <ThreadMark size={64} strands={5} animated />
          <p className="eyebrow">LOOMED · КАБИНЕТ ВРАЧА</p>
          <h1 className="auth-headline">Регистрация врача</h1>
          <p className="auth-body">
            Заявку рассматривает руководство клиники: доступ к переписке откроется после проверки.
          </p>
        </div>

        {error && <div className="alert alert-error">{error}</div>}

        <div className="alert alert-info">
          Аккаунт активируется после подтверждения администратором клиники.
          Если доступа нет, обратитесь к руководству клиники.
        </div>

        <label htmlFor="reg-clinicCode">Код клиники</label>
        <input id="reg-clinicCode" name="clinicCode" autoComplete="organization" value={form.clinicCode} onChange={set('clinicCode')} placeholder="Код клиники (4–20 символов)" minLength={4} maxLength={20} pattern="[A-Za-z0-9]{4,20}" required />

        <label htmlFor="reg-email">Email</label>
        <input id="reg-email" name="email" type="email" autoComplete="username" value={form.email} onChange={set('email')} required />

        <label htmlFor="reg-password">Пароль</label>
        <input id="reg-password" name="password" type="password" autoComplete="new-password" minLength={8} value={form.password} onChange={set('password')} required />
        <small className="field-hint">Не менее 8 символов: заглавная и строчная буквы, цифра и спецсимвол.</small>

        <label htmlFor="reg-confirmPassword">Подтвердите пароль</label>
        <input id="reg-confirmPassword" name="confirmPassword" type="password" autoComplete="new-password" minLength={8} value={form.confirmPassword} onChange={set('confirmPassword')} required />

        <label htmlFor="reg-lastName">Фамилия</label>
        <input id="reg-lastName" name="lastName" autoComplete="family-name" value={form.lastName} onChange={set('lastName')} required />

        <label htmlFor="reg-firstName">Имя</label>
        <input id="reg-firstName" name="firstName" autoComplete="given-name" value={form.firstName} onChange={set('firstName')} required />

        <label htmlFor="reg-middleName">Отчество</label>
        <input id="reg-middleName" name="middleName" autoComplete="additional-name" value={form.middleName} onChange={set('middleName')} />

        <label htmlFor="reg-jurisdiction">Регион аккаунта (юридический профиль)</label>
        <select id="reg-jurisdiction" name="jurisdiction" value={form.jurisdiction} onChange={set('jurisdiction')}>
          <option value="ru">Россия — LOOMED RU</option>
          <option value="international">Международный — LOOMED International</option>
        </select>
        <p className="auth-hint">
          Регион определяет правовой профиль аккаунта и размещение данных.
          Изменить его позже нельзя — для другой юрисдикции создаётся отдельный аккаунт.
        </p>

        <label htmlFor="reg-specialty">Специальность</label>
        <select id="reg-specialty" name="category" value={form.category} onChange={set('category')}>
          {SPECIALTIES.map((s) => <option key={s.value} value={s.value}>{s.label}</option>)}
        </select>
        {form.category === 'other' && (
          <>
            <label htmlFor="reg-customSpecialty">Укажите специальность</label>
            <input
              id="reg-customSpecialty"
              name="customSpecialty"
              value={form.customSpecialty}
              onChange={set('customSpecialty')}
              placeholder="Например: челюстно-лицевой хирург"
              minLength={2}
              maxLength={100}
              required
            />
          </>
        )}

        <button className="btn btn-primary" type="submit" disabled={isLoading}>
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
