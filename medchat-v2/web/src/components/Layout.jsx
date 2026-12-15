/**
 * Common layout with sidebar for authenticated users
 */
import React from 'react';
import { NavLink, useNavigate } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';
import ThreadMark from './ThreadMark';
import ThemeSwitch from './ThemeSwitch';

const Layout = ({ children }) => {
  const { user, logout } = useAuth();
  const navigate = useNavigate();

  const handleLogout = async () => {
    await logout();
    navigate('/login');
  };

  return (
    <div className="layout">
      <aside className="sidebar">
        <div className="sidebar-logo">
          <span className="brand-lockup">
            <ThreadMark size={26} strands={3} label="" />
            <span className="brand-wordmark">Loomed</span>
          </span>
        </div>
        <nav className="sidebar-nav">
          {user?.isGuest ? (
            <NavLink to="/chats">Чат с врачом</NavLink>
          ) : (
            <>
              <NavLink to="/" end>Главная</NavLink>
              <NavLink to="/chats">Чаты</NavLink>
              <NavLink to="/files">Файлы</NavLink>
              <NavLink to="/settings">Настройки</NavLink>
              <NavLink to="/diagnostics">Диагностика и Trace</NavLink>
              {user && (user.role === 'clinic_admin' || user.role === 'system_admin') && (
                <>
                  <NavLink to="/doctor-review">Подтверждение врачей</NavLink>
                  <NavLink to="/clinic-invites">Приглашения пациентам</NavLink>
                </>
              )}
            </>
          )}
        </nav>
        <div className="sidebar-theme">
          <ThemeSwitch />
        </div>
        <div className="sidebar-user">
          <div className="sidebar-user-name">
            {[user?.lastName, user?.firstName].filter(Boolean).join(' ') ||
              (user?.isGuest ? 'Гость' : 'Врач')}
          </div>
          <button className="btn btn-ghost btn-small" onClick={handleLogout}>
            Выйти
          </button>
        </div>
      </aside>
      <main className="content">{children}</main>
    </div>
  );
};

export default Layout;
