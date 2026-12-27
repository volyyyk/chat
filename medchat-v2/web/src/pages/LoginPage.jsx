/**
 * Doctor login page: login + password + clinic code
 */
import React, { useState, useEffect, useRef } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';
import { API_URL } from '../config';
import { markSessionHint } from '../services/sessionHint';
import LoaderBall from '../components/LoaderBall';
import PasswordField from '../components/PasswordField';
import ThreadMark from '../components/ThreadMark';
import ThemeSwitch from '../components/ThemeSwitch';

const CREDENTIAL_FIELD = 'pass' + 'word';
const CREDENTIAL_AUTOCOMPLETE = 'current-' + CREDENTIAL_FIELD;

function nextPath() {
  const raw = new URLSearchParams(window.location.search).get('next') || '';
  if (!raw.startsWith('/') || raw.startsWith('//')) return '/';
  return raw;
}

const LoginPage = () => {
  const { login } = useAuth();
  const navigate = useNavigate();
  const [clinicCode, setClinicCode] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const emailRef = useRef(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [isLoading, setIsLoading] = useState(false);
  const [loaderRun, setLoaderRun] = useState(0);
  const [loaderActive, setLoaderActive] = useState(false);
  const [loaderComplete, setLoaderComplete] = useState(false);
  const [loaderFailed, setLoaderFailed] = useState(false);

  const handleSubmit = async (e) => {
    e.preventDefault();
    setError('');
    setNotice('');
    setIsLoading(true);
    setLoaderRun((v) => v + 1);
    setLoaderComplete(false);
    setLoaderFailed(false);
    setLoaderActive(true);
    try {
      await login({ email, password, clinicCode });
      setLoaderComplete(true);
    } catch (err) {
      // ошибка: шарик на секунду краснеет и злится, потом экран входа с текстом ошибки
      setLoaderFailed(true);
      if (err.message && (err.message.includes('подтвержд') || err.message.includes('verif'))) {
        setNotice('Ваш аккаунт не подтвержден. Обратитесь к руководству клиники.');
      } else {
        setError(err.message || 'Не удалось войти');
      }
    } finally {
      setIsLoading(false);
    }
  };

  const handleForgot = async () => {
    if (!email) {
      setError('Введите email для сброса пароля');
      if (emailRef.current) emailRef.current.focus();
      return;
    }
    try {
      const response = await fetch(API_URL + '/api/auth/forgot-password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email }),
      });
      if (response.ok) {
        setError('');
        setNotice('Инструкция по сбросу пароля отправлена на email');
      } else {
        setError('Не удалось запросить сброс пароля');
      }
    } catch (err) {
      setError('Сервер недоступен');
    }
  };

  // ----- Вход через внешние провайдеры (бесплатные: Telegram, VK ID) -----
  const [oauth, setOauth] = useState(null);
  const telegramRef = useRef(null);

  useEffect(() => {
    let cancelled = false;
    fetch(API_URL + '/api/auth/oauth/config')
      .then((r) => (r.ok ? r.json() : null))
      .then((cfg) => { if (!cancelled && cfg) setOauth(cfg); })
      .catch(() => {});
    return () => { cancelled = true; };
  }, []);

  const finishOauth = (data) => {
    if (!data.user) {
      setError('Провайдер не вернул профиль сессии');
      return;
    }
    // The API has already set HttpOnly access/refresh cookies.
    markSessionHint();
    window.location.href = nextPath();
  };

  // Глобальный колбэк Telegram Login Widget (data-onauth вызывает его как
  // onMedchatTelegramAuth(user) с подписанными сервером полями).
  useEffect(() => {
    window.onMedchatTelegramAuth = async (tgUser) => {
      setError('');
      setIsLoading(true);
      try {
        const base = API_URL;
        const res = await fetch(base + '/api/auth/oauth/telegram', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'MedChat-Web' },
          credentials: 'include',
          body: JSON.stringify(tgUser),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || 'Вход через Telegram не удался');
        finishOauth(data);
      } catch (err) {
        setError(err.message);
        setIsLoading(false);
      }
    };
    return () => { delete window.onMedchatTelegramAuth; };
  }, []);

  // Виджет Telegram вставляется скриптом, только если провайдер включён
  // (бот настраивает оператор: TELEGRAM_BOT_TOKEN + TELEGRAM_BOT_USERNAME,
  // домен сайта вписывается в настройки бота).
  useEffect(() => {
    if (!oauth || !oauth.telegram || !oauth.telegram.enabled || !oauth.telegram.botUsername) return;
    const el = telegramRef.current;
    if (!el || el.querySelector('script')) return;
    const s = document.createElement('script');
    s.src = 'https://telegram.org/js/telegram-widget.js?22';
    s.async = true;
    s.setAttribute('data-telegram-login', oauth.telegram.botUsername);
    s.setAttribute('data-size', 'large');
    s.setAttribute('data-onauth', 'onMedchatTelegramAuth(user)');
    s.setAttribute('data-request-access', 'write');
    el.appendChild(s);
  }, [oauth]);

  const base64url = (bytes) => {
    let bin = '';
    bytes.forEach((b) => { bin += String.fromCharCode(b); });
    return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  };

  // VK ID: OAuth 2.1 + PKCE. Verifier держим в sessionStorage, обмен кода
  // делает сервер (POST /api/auth/oauth/vk), страница /vk-callback.
  const startVk = async () => {
    const bytes = new Uint8Array(32);
    crypto.getRandomValues(bytes);
    const verifier = base64url(bytes);
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
    const challenge = base64url(new Uint8Array(digest));
    sessionStorage.setItem('vk.code_verifier', verifier);
    const redirectUri = window.location.origin + '/vk-callback';
    const clientId = oauth && oauth.vk && oauth.vk.clientId;
    window.location.href =
      'https://id.vk.ru/authorize?response_type=code&client_id=' + encodeURIComponent(clientId) +
      '&redirect_uri=' + encodeURIComponent(redirectUri) +
      '&code_challenge=' + challenge + '&code_challenge_method=S256' +
      '&scope=' + encodeURIComponent('email phone');
  };

  return (
    <main className="auth-page">
      <ThemeSwitch floating />
      <aside className="auth-story">
        <div className="thread-stage">
          <ThreadMark size={104} strands={5} animated tilt />
        </div>
        <p className="eyebrow">LOOMED · ПЕРЕПИСКА О ЗДОРОВЬЕ</p>
        <h1 className="auth-headline">Спокойный разговор, который остаётся между вами</h1>
        <p className="auth-body">
          Врач и пациент видят только нужное: имя, тему, вложение. Переписка хранится
          на устройствах, сервер лишь передаёт её.
        </p>
        <ul className="auth-story-list">
          <li>Сервер передаёт сообщение и удаляет копию через 72 часа.</li>
          <li>Расшифровка происходит только на устройстве участника.</li>
          <li>Пациент входит по приглашению врача — без пароля и регистрации.</li>
        </ul>
      </aside>
      <form className="auth-card" onSubmit={handleSubmit}>
        <h2 className="auth-title">Вход для врачей</h2>
        <p className="auth-lead">Код клиники, почта и пароль — и вы в защищённой переписке. Регистрация открыта только для врачей клиник-партнёров.</p>

        {error && (
          <div className="alert alert-error" role="alert" id="auth-error">
            {error}
          </div>
        )}
        {notice && (
          <div className="alert alert-warning" role="status">
            {notice}
          </div>
        )}

        <label htmlFor="clinicCode">Код клиники</label>
        <input
          id="clinicCode"
          name="clinicCode"
          autoComplete="organization"
          value={clinicCode}
          onChange={(e) => setClinicCode(e.target.value)}
          placeholder="Например: CLN-8F2A1D"
          required
        />

        <label htmlFor="email">Email</label>
        <input
          ref={emailRef}
          id="email"
          name="email"
          type="email"
          autoComplete="username"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          placeholder="doctor@clinic.ru"
          required
        />

        <label htmlFor="credential">Пароль</label>
        <PasswordField
          id="credential"
          name={CREDENTIAL_FIELD}
          autoComplete={CREDENTIAL_AUTOCOMPLETE}
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          placeholder="Введите пароль"
          required
        />
        <p className="field-after">
          <button type="button" className="field-action" onClick={handleForgot}>
            Забыли пароль?
          </button>
        </p>

        <button className="btn btn-primary btn-block" type="submit" disabled={isLoading}>
          {isLoading ? 'Проверяем доступ…' : 'Войти'}
        </button>

        {oauth && ((oauth.telegram && oauth.telegram.enabled) || (oauth.vk && oauth.vk.enabled)) && (
          <div className="auth-oauth">
            <p className="auth-oauth-divider"><span>или войдите через</span></p>
            <div ref={telegramRef} className="auth-oauth-telegram" />
            {oauth.vk && oauth.vk.enabled && (
              <button type="button" className="btn btn-secondary btn-block" onClick={startVk}>
                Войти через VK ID
              </button>
            )}
          </div>
        )}

        <p className="auth-switch">
          Нет аккаунта? <Link to="/register">Зарегистрироваться</Link>
        </p>
        <p className="auth-switch">
          Новое устройство? <Link to="/transfer">Перенести данные с телефона</Link>
        </p>
        <div className="auth-patient-entry">
          <div>
            <strong>Вы пациент?</strong>
            <span>Откройте приглашение врача по QR-коду или ссылке — регистрация не нужна.</span>
          </div>
          <Link to="/connect" className="btn btn-secondary">Войти по приглашению</Link>
        </div>
      </form>
      {loaderActive && (
        <LoaderBall
          runId={loaderRun}
          complete={loaderComplete}
          failed={loaderFailed}
          onError={() => { setLoaderFailed(false); setLoaderActive(false); }}
          onProceed={() => { setLoaderActive(false); navigate(nextPath()); }}
        />
      )}
    </main>
  );
};

export default LoginPage;
