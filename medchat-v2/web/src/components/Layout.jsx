/**
 * Оболочка приложения Loomed.
 *
 * На компьютере разделы живут в боковой колонке, а на телефоне — в нижней
 * панели из четырёх вкладок: «Главная», «Чаты», «Файлы» и «Ещё» (шторка с
 * диагностикой, Trace, настройками, темой и выходом). Так экран занят
 * содержанием, а не меню.
 */
import React, { useEffect, useRef, useState } from 'react';
import { NavLink, useNavigate, useLocation } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';
import ThreadMark from './ThreadMark';
import ThemeSwitch from './ThemeSwitch';

const ICONS = {
  home: 'M3 10.5 12 3l9 7.5M5.5 9.5V20h13V9.5',
  chat: 'M4 5.5h16v11H9l-5 4v-15Z',
  file: 'M13 3.5H6.5v17h11V8L13 3.5Zm0 0V8h4.5',
  shield: 'M12 3.5 5 6v6c0 4 3 7 7 8.5 4-1.5 7-4.5 7-8.5V6l-7-2.5Zm-3 8.5 2.2 2.2L15.5 10',
  users: 'M8.5 11a3 3 0 1 0 0-6 3 3 0 0 0 0 6Zm-6 9c0-3.2 2.7-5.5 6-5.5s6 2.3 6 5.5M16 5.6a3 3 0 0 1 0 5.8M17.5 20c0-2.6-1-4.5-2.5-5.4',
  pulse: 'M3 12.5h4l2.5-6 4 12 2.5-6H21',
  settings: 'M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6Zm8-3-2.2-.9-.6-1.5 1-2.1-2-2-2 1-1.6-.6L11.7 3h-2.8L8 5.9l-1.6.6-2-1-2 2 1 2.1-.6 1.5L1 12l1.8.9.6 1.5-1 2.1 2 2 2-1 1.6.6.9 2.9h2.8l.9-2.9 1.6-.6 2 1 2-2-1-2.1.6-1.5L20 12Z',
  logout: 'M15 6.5V4.5H4.5v15H15v-2M12 12h9m0 0-3.2-3.2M21 12l-3.2 3.2',
  close: 'M6 6l12 12M18 6 6 18',
  more: 'M5 12h.01M12 12h.01M19 12h.01',
  calendar: 'M4.5 6.5h15v14h-15v-14Zm3 -3v4m9 -4v4m-12 3h15M9.5 13.5h2m3 0h2m-7 4h2m3 0h2',
  wallet: 'M4 7.5h16v12H4v-12Zm0 0 12-4v4M16.5 13.5h.01',
  sparkles: 'M12 3l1.8 4.7L18.5 9.5l-4.7 1.8L12 16l-1.8-4.7L5.5 9.5l4.7-1.8L12 3Zm6 9 .9 2.1 2.1.9-2.1.9L18 18l-.9-2.1-2.1-.9 2.1-.9L18 12Z',
  queue: 'M5 7h14M5 12h14M5 17h9M3 7h.01M3 12h.01M3 17h.01',
};

const Icon = ({ name, size = 18 }) => (
  <svg
    className="nav-icon"
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth={name === 'more' ? 2.2 : 1.5}
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
    focusable="false"
  >
    <path d={ICONS[name]} />
  </svg>
);

const initialsOf = (user) => {
  const source = [user?.firstName, user?.lastName].filter(Boolean).join(' ');
  const parts = source.trim().split(/\s+/).filter(Boolean).slice(0, 2);
  if (!parts.length) return user?.isGuest ? 'Г' : 'Л';
  return parts.map((part) => part[0].toUpperCase()).join('');
};

const ROLE_LABEL = {
  doctor: 'Врач',
  clinic_admin: 'Администратор клиники',
  system_admin: 'Администратор системы',
  patient: 'Пациент',
};

const Layout = ({ children }) => {
  const { user, logout } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  const [menuOpen, setMenuOpen] = useState(false);
  const closeRef = useRef(null);
  const moreRef = useRef(null);

  const isChatRoom = /^\/chats\/[^/]+/.test(location.pathname);
  const isMoreActive =
    /^\/(diagnostics|settings|doctor-review|clinic-invites)/.test(location.pathname);

  useEffect(() => {
    setMenuOpen(false);
  }, [location.pathname]);

  useEffect(() => {
    if (!menuOpen) return undefined;
    const onKey = (event) => {
      if (event.key === 'Escape') setMenuOpen(false);
      if (event.key === 'Tab') {
        const nodes = document.querySelectorAll(
          '.more-sheet a[href], .more-sheet button:not(:disabled), .more-sheet [tabindex]:not([tabindex="-1"])'
        );
        if (!nodes.length) return;
        const first = nodes[0];
        const last = nodes[nodes.length - 1];
        if (event.shiftKey && document.activeElement === first) {
          event.preventDefault();
          last.focus();
        } else if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault();
          first.focus();
        }
      }
    };
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    document.addEventListener('keydown', onKey);
    const timer = setTimeout(() => closeRef.current?.focus(), 30);
    return () => {
      clearTimeout(timer);
      document.body.style.overflow = prevOverflow;
      document.removeEventListener('keydown', onKey);
      if (moreRef.current) moreRef.current.focus();
    };
  }, [menuOpen]);

  const handleLogout = async () => {
    await logout();
    navigate('/login');
  };

  const isClinicAdmin = user && (user.role === 'clinic_admin' || user.role === 'system_admin');
  const displayName =
    [user?.lastName, user?.firstName].filter(Boolean).join(' ') ||
    (user?.isGuest ? 'Гость клиники' : 'Врач');

  const navLink = (to, icon, label, end = false) => (
    <NavLink key={to} to={to} end={end} onClick={() => setMenuOpen(false)}>
      <Icon name={icon} />
      <span>{label}</span>
    </NavLink>
  );

  const tabLink = (to, icon, label, end = false) => (
    <NavLink key={to} to={to} end={end} className="tabbar-item">
      <Icon name={icon} size={22} />
      <span>{label}</span>
    </NavLink>
  );

  const sheetLink = (to, icon, label) => (
    <NavLink key={to} to={to} className="more-sheet-link" onClick={() => setMenuOpen(false)}>
      <Icon name={icon} size={20} />
      <span>{label}</span>
      <span className="more-sheet-arrow" aria-hidden="true">›</span>
    </NavLink>
  );

  const layoutClass =
    'layout' + (menuOpen ? ' is-menu-open' : '') + (isChatRoom ? ' is-chat-route' : '');

  return (
    <div className={layoutClass}>
      <header className="topbar">
        <span className="brand-lockup brand-lockup--top">
          <ThreadMark size={24} strands={3} label="" />
          <span className="brand-wordmark">Loomed</span>
        </span>
        <span className="topbar-status">
          <span className="status-dot" aria-hidden="true" />
          <span className="topbar-status-text">Защищённая связь</span>
        </span>
      </header>

      <aside className="sidebar" id="loomed-nav">
        <div className="sidebar-brand">
          <span className="brand-lockup">
            <ThreadMark size={30} strands={5} label="" />
            <span className="brand-wordmark">Loomed</span>
          </span>
          <span className="sidebar-tagline">Защищённая переписка о здоровье</span>
        </div>

        <nav className="sidebar-nav" aria-label="Разделы">
          {user?.isGuest ? (
            <div className="nav-group">{navLink('/chats', 'chat', 'Чат с врачом')}</div>
          ) : (
            <>
              <div className="nav-group">
                <p className="nav-group-label">Работа</p>
                {navLink('/', 'home', 'Главная', true)}
                {navLink('/chats', 'chat', 'Чаты')}
                {navLink('/files', 'file', 'Файлы')}
                {navLink('/appointments', 'calendar', 'Записи')}
                {navLink('/waiting-room', 'queue', 'Приёмная')}
                {navLink('/vitals', 'pulse', 'Показатели')}
                {navLink('/ai-tools', 'sparkles', 'ИИ-инструменты')}
              </div>
              {isClinicAdmin && (
                <div className="nav-group">
                  <p className="nav-group-label">Клиника</p>
                  {navLink('/doctor-review', 'shield', 'Подтверждение врачей')}
                  {navLink('/clinic-invites', 'users', 'Приглашения пациентам')}
                </div>
              )}
              <div className="nav-group">
                <p className="nav-group-label">Система</p>
                {navLink('/diagnostics', 'pulse', 'Диагностика и Trace')}
                {navLink('/balance', 'wallet', 'Баланс и платежи')}
                {navLink('/settings', 'settings', 'Настройки')}
              </div>
            </>
          )}
        </nav>

        <div className="sidebar-foot">
          <div className="sidebar-theme">
            <ThemeSwitch />
          </div>
          <div className="sidebar-user">
            <span className="user-avatar" aria-hidden="true">{initialsOf(user)}</span>
            <span className="user-meta">
              <span className="user-name">{displayName}</span>
              <span className="user-role">{ROLE_LABEL[user?.role] || (user?.isGuest ? 'Гость' : 'Участник')}</span>
            </span>
            <button
              className="user-exit"
              type="button"
              onClick={handleLogout}
              aria-label="Выйти из аккаунта"
              title="Выйти"
            >
              <Icon name="logout" size={17} />
            </button>
          </div>
        </div>
      </aside>

      <main className="content">{children}</main>

      <nav className="tabbar" aria-label="Основные разделы">
        {user?.isGuest ? (
          <>
            {tabLink('/chats', 'chat', 'Чат с врачом')}
            <button
              ref={moreRef}
              type="button"
              className={'tabbar-item tabbar-more' + (isMoreActive ? ' active' : '')}
              aria-haspopup="dialog"
              aria-expanded={menuOpen}
              aria-controls="loomed-more"
              aria-current={isMoreActive ? 'page' : undefined}
              onClick={() => setMenuOpen(true)}
            >
              <Icon name="more" size={22} />
              <span>Ещё</span>
            </button>
          </>
        ) : (
          <>
            {tabLink('/', 'home', 'Главная', true)}
            {tabLink('/chats', 'chat', 'Чаты')}
            {tabLink('/files', 'file', 'Файлы')}
            <button
              ref={moreRef}
              type="button"
              className={'tabbar-item tabbar-more' + (isMoreActive ? ' active' : '')}
              aria-haspopup="dialog"
              aria-expanded={menuOpen}
              aria-controls="loomed-more"
              aria-current={isMoreActive ? 'page' : undefined}
              onClick={() => setMenuOpen(true)}
            >
              <Icon name="more" size={22} />
              <span>Ещё</span>
            </button>
          </>
        )}
      </nav>

      {menuOpen && (
        <>
          <button
            className="sheet-scrim"
            type="button"
            tabIndex={-1}
            aria-hidden="true"
            onClick={() => setMenuOpen(false)}
          />
          <section
            className="more-sheet"
            id="loomed-more"
            role="dialog"
            aria-modal="true"
            aria-label="Ещё"
          >
            <div className="more-sheet-head">
              <span className="more-sheet-title">Ещё</span>
              <button
                ref={closeRef}
                type="button"
                className="more-sheet-close"
                aria-label="Закрыть меню"
                onClick={() => setMenuOpen(false)}
              >
                <Icon name="close" size={20} />
              </button>
            </div>
            <div className="more-sheet-list">
              {sheetLink('/settings', 'settings', 'Настройки')}
              {!user?.isGuest && sheetLink('/diagnostics', 'pulse', 'Диагностика и Trace')}
              {!user?.isGuest && sheetLink('/appointments', 'calendar', 'Записи')}
              {!user?.isGuest && sheetLink('/waiting-room', 'queue', 'Приёмная')}
              {!user?.isGuest && sheetLink('/vitals', 'pulse', 'Показатели')}
              {!user?.isGuest && sheetLink('/ai-tools', 'sparkles', 'ИИ-инструменты')}
              {!user?.isGuest && sheetLink('/insurance', 'shield', 'Страховые обращения')}
              {!user?.isGuest && sheetLink('/balance', 'wallet', 'Баланс и платежи')}
              {isClinicAdmin && sheetLink('/doctor-review', 'shield', 'Подтверждение врачей')}
              {isClinicAdmin && sheetLink('/clinic-invites', 'users', 'Приглашения пациентам')}
            </div>
            <div className="more-sheet-theme">
              <span className="more-sheet-label">Тема оформления</span>
              <ThemeSwitch />
            </div>
            <div className="more-sheet-user">
              <span className="user-avatar" aria-hidden="true">{initialsOf(user)}</span>
              <span className="user-meta">
                <span className="user-name">{displayName}</span>
                <span className="user-role">{ROLE_LABEL[user?.role] || (user?.isGuest ? 'Гость' : 'Участник')}</span>
              </span>
              <button className="btn btn-secondary btn-small more-sheet-exit" type="button" onClick={handleLogout}>
                <Icon name="logout" size={16} />
                Выйти
              </button>
            </div>
          </section>
        </>
      )}
    </div>
  );
};

export default Layout;
