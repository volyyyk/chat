/**
 * Оболочка приложения Loomed.
 *
 * Одна нить на экран: активный раздел помечен коротким штрихом-волокном слева,
 * а не заливкой-пилюлей. На телефоне навигация уходит в шторку под шапкой,
 * чтобы горизонтальная лента пунктов не выглядела как чужой продукт.
 */
import React, { useEffect, useState } from 'react';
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
  menu: 'M4 7h16M4 12h16M4 17h16',
  close: 'M6 6l12 12M18 6 6 18',
};

const Icon = ({ name, size = 18 }) => (
  <svg
    className="nav-icon"
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.5"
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

  useEffect(() => {
    setMenuOpen(false);
  }, [location.pathname]);

  useEffect(() => {
    if (!menuOpen) return undefined;
    const onKey = (event) => {
      if (event.key === 'Escape') setMenuOpen(false);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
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

  return (
    <div className={'layout' + (menuOpen ? ' is-menu-open' : '')}>
      <header className="topbar">
        <button
          className="topbar-burger"
          type="button"
          aria-expanded={menuOpen}
          aria-controls="loomed-nav"
          aria-label={menuOpen ? 'Закрыть меню' : 'Открыть меню'}
          onClick={() => setMenuOpen((open) => !open)}
        >
          <Icon name={menuOpen ? 'close' : 'menu'} size={20} />
        </button>
        <span className="brand-lockup brand-lockup--top">
          <ThreadMark size={24} strands={3} label="" />
          <span className="brand-wordmark">Loomed</span>
        </span>
        <span className="topbar-status">
          <span className="status-dot" aria-hidden="true" />
          Защищённая связь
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

      <button
        className="nav-scrim"
        type="button"
        tabIndex={-1}
        aria-hidden="true"
        onClick={() => setMenuOpen(false)}
      />

      <main className="content">{children}</main>
    </div>
  );
};

export default Layout;
