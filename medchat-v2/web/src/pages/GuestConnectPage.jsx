/**
 * Guest Connect Page: вход пациента по QR-приглашению БЕЗ регистрации.
 * Публичный маршрут /connect?token=... (вне Protected).
 *
 * Сценарий: врач показывает QR (POST /api/chats/invites), пациент сканирует
 * его камерой, попадает сюда, видит врача и клинику, даёт согласие на
 * обработку персональных данных (152-ФЗ) и сразу попадает в чат с врачом.
 */
import React, { useState, useEffect } from 'react';
import { useSearchParams, useNavigate } from 'react-router-dom';
import { api } from '../services/api';
import { INVITE_ERRORS, buildInvitePath, parseInviteInput } from '../services/inviteLink';
import { ensureRegisteredKey } from '../services/e2eCrypto';
import { markSessionHint } from '../services/sessionHint';
import ThemeSwitch from '../components/ThemeSwitch';
import ThreadMark from '../components/ThreadMark';

const INVITE_ERROR_TEXT = {
  [INVITE_ERRORS.EMPTY]: 'Ссылка приглашения пуста. Попросите врача показать QR-код заново.',
  [INVITE_ERRORS.UNSAFE_LINK]: 'Это не ссылка приглашения Loomed.',
  [INVITE_ERRORS.NOT_INVITE_LINK]: 'Ссылка ведёт не на страницу приглашения Loomed.',
  [INVITE_ERRORS.BAD_TOKEN]: 'Код приглашения повреждён или скопирован не полностью.',
};

const GuestConnectPage = () => {
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();
  const parsedInvite = parseInviteInput(searchParams.get('token') || '');
  const token = parsedInvite.token || '';
  const [preview, setPreview] = useState(null);
  const [loadError, setLoadError] = useState('');
  const [error, setError] = useState('');
  const [consent, setConsent] = useState(false);
  const [firstName, setFirstName] = useState('');
  const [lastName, setLastName] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [manualInvite, setManualInvite] = useState('');

  useEffect(() => {
    let cancelled = false;
    setPreview(null);
    setLoadError('');
    setError('');
    setConsent(false);
    const load = async () => {
      try {
        const data = await api.get('/api/guest/invites/' + encodeURIComponent(token), { auth: false });
        if (!cancelled) setPreview(data);
      } catch (err) {
        if (!cancelled) setLoadError(err.message || 'Не удалось загрузить приглашение');
      }
    };
    if (parsedInvite.error && parsedInvite.error !== INVITE_ERRORS.EMPTY) {
      setLoadError(INVITE_ERROR_TEXT[parsedInvite.error] || INVITE_ERROR_TEXT[INVITE_ERRORS.BAD_TOKEN]);
      return () => { cancelled = true; };
    }
    if (token) load();
    return () => { cancelled = true; };
  }, [token, parsedInvite.error]);

  const openManualInvite = (e) => {
    e.preventDefault();
    const parsed = parseInviteInput(manualInvite);
    if (parsed.error) {
      setLoadError(
        parsed.error === INVITE_ERRORS.EMPTY
          ? 'Вставьте полную ссылку приглашения или 64-символьный токен.'
          : INVITE_ERROR_TEXT[parsed.error]
      );
      return;
    }
    setLoadError('');
    navigate(buildInvitePath(parsed.token));
  };

  const join = async (e) => {
    e.preventDefault();
    if (!consent || submitting) return;
    setSubmitting(true);
    setError('');
    try {
      const data = await api.post(
        '/api/guest/join',
        {
          token,
          consent,
          firstName: firstName.trim() || undefined,
          lastName: lastName.trim() || undefined,
        },
        { auth: false }
      );
      // The API has already issued the HttpOnly session cookies.
      // Сессия сохраняется сразу: invite одноразовый. Если сеть помешает
      // регистрации ключа, ChatPage повторит её и покажет понятную ошибку,
      // но пациент не потеряет уже созданный гостевой аккаунт.
      try {
        await ensureRegisteredKey(data.user.id);
      } catch (keyError) {
        console.warn('Guest E2E key registration pending:', keyError.message);
      }
      // Reload so AuthContext restores the new HttpOnly session cookie.
      markSessionHint();
      window.location.href = '/chats/' + data.chat.id;
    } catch (err) {
      setError(err.message);
      setSubmitting(false);
    }
  };

  const goBack = () => {
    // React Router хранит индекс записи внутри history.state. history.length
    // ненадёжен: при открытии QR из камеры там может быть только внешняя страница.
    const index = window.history.state && window.history.state.idx;
    if (Number.isInteger(index) && index > 0) {
      navigate(-1);
    } else {
      navigate('/login', { replace: true });
    }
  };

  return (
    <main className="card guest-connect-card" aria-labelledby="guest-connect-title">
      <ThemeSwitch floating />
      <div className="guest-connect-topbar">
        <button type="button" className="btn btn-ghost guest-back-button" onClick={goBack}>
          <span aria-hidden="true">‹</span> Назад
        </button>
        <span className="guest-secure-label"><span aria-hidden="true">●</span> Защищённое приглашение</span>
      </div>
      <div className="guest-brand">
        <ThreadMark size={56} strands={3} />
        <p className="eyebrow">LOOMED · ПРИГЛАШЕНИЕ</p>
      </div>
      <h2 id="guest-connect-title">Переписка с врачом</h2>
      <p className="guest-intro">Подключитесь к врачу через безопасный чат. Сообщения хранятся на вашем устройстве.</p>

      {loadError && <div className="alert alert-error">{loadError}</div>}
      {error && <div className="alert alert-error">{error}</div>}

      {!token && (
        <section className="guest-manual-entry">
          <p className="muted">
            Откройте ссылку из сообщения врача или отсканируйте его QR-код камерой телефона.
            Если ссылка не открылась автоматически, вставьте её сюда.
          </p>
          <form onSubmit={openManualInvite}>
            <label className="guest-field-label" htmlFor="guest-invite-link">Ссылка или токен приглашения</label>
            <input
              id="guest-invite-link"
              value={manualInvite}
              onChange={(e) => setManualInvite(e.target.value)}
              placeholder="https://…/connect?token=…"
              autoComplete="off"
            />
            <button type="submit" className="btn btn-primary" disabled={!manualInvite.trim()}>
              Открыть приглашение
            </button>
          </form>
        </section>
      )}

      {token && !preview && !loadError && <div className="muted">Загрузка приглашения...</div>}

      {preview && !preview.valid && (
        <div className="alert alert-error">
          {preview.alreadyUsed
            ? 'Это приглашение уже использовано. Попросите врача создать новое.'
            : (preview.expired
              ? 'Срок действия приглашения истёк или оно отозвано. Попросите врача показать QR-код заново.'
              : 'Приглашение недействительно. Попросите врача показать QR-код заново.')}
        </div>
      )}

      {preview && preview.valid && (
        <form onSubmit={join}>
          <div className="guest-doctor">
            <span className="guest-doctor-avatar" aria-hidden="true">
              {preview.doctor.fullName
                .split(/\s+/)
                .filter(Boolean)
                .slice(0, 2)
                .map((part) => part[0])
                .join('')
                .toUpperCase()}
            </span>
            <span className="guest-doctor-body">
              <span className="guest-doctor-label">ВАШ ВРАЧ</span>
              <span className="guest-doctor-name">{preview.doctor.fullName}</span>
              {preview.doctor.clinic && preview.doctor.clinic.name && (
                <span className="guest-doctor-meta">{preview.doctor.clinic.name}</span>
              )}
              {preview.doctor.specialties && preview.doctor.specialties.length > 0 && (
                <span className="guest-doctor-meta">{preview.doctor.specialties.join(', ')}</span>
              )}
            </span>
          </div>

          <p className="guest-note">
            Вход без регистрации: вы сразу попадёте в защищённый чат с врачом. Имя и фамилию можно не указывать —
            врач увидит только то, что вы напишете сами.
          </p>

          <label className="guest-field-label" htmlFor="guest-first-name">Имя (необязательно)</label>
          <input
            id="guest-first-name"
            placeholder="Ваше имя"
            value={firstName}
            onChange={(e) => setFirstName(e.target.value)}
            maxLength={100}
          />
          <label className="guest-field-label" htmlFor="guest-last-name">Фамилия (необязательно)</label>
          <input
            id="guest-last-name"
            placeholder="Ваша фамилия"
            value={lastName}
            onChange={(e) => setLastName(e.target.value)}
            maxLength={100}
          />

          <label className="guest-consent">
            <input
              type="checkbox"
              checked={consent}
              onChange={(e) => setConsent(e.target.checked)}
            />
            <span>
              Я даю согласие на обработку персональных данных и ознакомлен(а)
              с условиями обработки (152-ФЗ). Без согласия вход невозможен.
            </span>
          </label>

          <button
            type="submit"
            className="btn btn-primary"
            disabled={!consent || submitting}
          >
            {submitting ? 'Входим...' : 'Войти в чат с врачом'}
          </button>
        </form>
      )}
    </main>
  );
};

export default GuestConnectPage;
