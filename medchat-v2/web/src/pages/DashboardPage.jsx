/**
 * Doctor dashboard: stats, recent chats, balance
 */
import React, { useState, useEffect, useCallback } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../services/api';
import { useAuth } from '../context/AuthContext';
import ThreadMark from '../components/ThreadMark';

const cleanText = (value) =>
  String(value || '')
    .replace(/\uFFFD/g, '')
    .replace(/[\u0000-\u001F\u007F-\u009F]/g, '')
    .replace(/\s+/g, ' ')
    .trim();

const chatTitle = (chat) => {
  const patientName = chat.patient && (chat.patient.fullName || (chat.patient.user && chat.patient.user.fullName));
  const doctorName = chat.doctor && (chat.doctor.fullName || (chat.doctor.user && chat.doctor.user.fullName));
  return cleanText(patientName || doctorName || chat.title) || 'Пациент';
};

const initialsOf = (name) => {
  const parts = cleanText(name).split(/\s+/).filter(Boolean).slice(0, 2);
  return parts.map((part) => part[0].toUpperCase()).join('') || '?';
};

const stampOf = (chat) => {
  const raw = (chat.lastMessage && chat.lastMessage.createdAt) || chat.lastMessageAt || chat.updatedAt || chat.createdAt;
  if (!raw) return '';
  const date = new Date(raw);
  if (Number.isNaN(date.getTime())) return '';
  const today = new Date();
  const sameDay = date.toDateString() === today.toDateString();
  return sameDay
    ? date.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })
    : date.toLocaleDateString('ru-RU', { day: '2-digit', month: 'short' });
};

const previewOf = (chat) => {
  const last = chat.lastMessage;
  if (!last) return 'Нет сообщений';
  if (last.isEncrypted) return 'Защищённое сообщение';
  return cleanText(last.content) || 'Вложение';
};

const DashboardPage = () => {
  const { user } = useAuth();
  const isDoctor = user?.role === 'doctor';
  const [chats, setChats] = useState([]);
  const [balance, setBalance] = useState(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [reloadKey, setReloadKey] = useState(0);

  const load = useCallback(async () => {
    void reloadKey;
    setLoading(true);
    setError('');
    try {
      const data = await api.get('/api/chats?limit=5');
      setChats((data.data || []).filter((c) => c.status !== 'deleted'));
    } catch (err) {
      setError(err.message || 'Не удалось загрузить данные');
      setChats([]);
    } finally {
      setLoading(false);
    }
    if (!isDoctor) return;
    try {
      const bal = await api.get('/api/payments/doctor/balance');
      setBalance(bal.data || bal);
    } catch (err) {
      setBalance(null);
    }
  }, [isDoctor, reloadKey]);

  useEffect(() => { load(); }, [load]);

  const unread = chats.reduce((sum, chat) => sum + (chat.unreadCount || 0), 0);
  const balanceLabel = balance && balance.available != null ? balance.available + ' ₽' : '—';
  const showEmpty = !loading && !error && chats.length === 0;

  return (
    <div className="dash">
      <header className="dash-hero">
        <div className="dash-hero-text">
          <p className="eyebrow">ПЕРЕПИСКА О ЗДОРОВЬЕ</p>
          <h1 className="dash-title">{isDoctor ? 'Кабинет врача' : 'Ваша переписка'}</h1>
          <p className="dash-lede">
            {isDoctor
              ? 'Пациент видит только имя, тему и вложение. Переписка хранится на устройствах, а не в открытом виде на сервере.'
              : 'Врач отвечает в удобное время, а история разговора остаётся на вашем устройстве.'}
          </p>
        </div>
        <div className="dash-hero-actions">
          {isDoctor && (
            <Link to="/chats" className="btn btn-primary dash-hero-action">К чатам</Link>
          )}
          <Link to="/settings" className="btn btn-secondary dash-hero-action">Настройки</Link>
        </div>
      </header>
      {error && (
        <div className="alert alert-error dash-error" role="alert">
          <span>Не удалось загрузить сводку: {error}</span>
          <button type="button" className="btn btn-secondary btn-small" onClick={() => setReloadKey((k) => k + 1)}>
            Повторить
          </button>
        </div>
      )}

      <div className="dash-stats">
        <div className="dash-stat">
          <span className="dash-stat-label">Активные чаты</span>
          <span className="dash-stat-value">{loading ? '—' : chats.length}</span>
        </div>
        <div className="dash-stat">
          <span className="dash-stat-label">Непрочитанные</span>
          <span className="dash-stat-value">{loading ? '—' : unread}</span>
        </div>
        {isDoctor && (
          <div className="dash-stat">
            <span className="dash-stat-label">Баланс (тестовый)</span>
            <span className="dash-stat-value">{loading ? '—' : balanceLabel}</span>
          </div>
        )}
      </div>

      <section className="dash-section">
        <div className="dash-section-head">
          <div>
            <h3 className="section-title">Последние чаты</h3>
            <p className="dash-section-sub">Пять последних диалогов с новыми сообщениями</p>
          </div>
          <Link to="/chats" className="dash-link">Все чаты →</Link>
        </div>
        <div className="card dash-recent">
          {loading && (
            <div className="skeleton-list" role="status" aria-label="Загружаем последние чаты">
              {[0, 1, 2].map((i) => (
                <div key={i} className="skeleton-row skeleton-chat" aria-hidden="true">
                  <span className="skeleton skeleton-avatar" />
                  <span className="skeleton-chat-lines">
                    <span className="skeleton skeleton-line skeleton-line-name" />
                    <span className="skeleton skeleton-line skeleton-line-text" />
                  </span>
                </div>
              ))}
            </div>
          )}
          {showEmpty && (
            <div className="empty">
              <ThreadMark size={52} strands={5} label="" />
              <p className="empty-title">Пока нет переписки</p>
              <p className="empty-text">
                {isDoctor
                  ? 'Пригласите пациента по QR — он подключится без регистрации и напишет в чат.'
                  : 'Начните переписку с врачом — чат появится здесь.'}
              </p>
              {isDoctor && <Link to="/chats" className="btn btn-primary btn-small">Пригласить пациента</Link>}
            </div>
          )}
          {!loading && chats.length > 0 && (
            <ul className="dash-list">
              {chats.map((chat) => {
                const stamp = stampOf(chat);
                const title = chatTitle(chat);
                return (
                  <li key={chat.id}>
                    <Link to={'/chats/' + chat.id} className="dash-row">
                      <span className="chat-avatar" aria-hidden="true">{initialsOf(title)}</span>
                      <span className="dash-row-main">
                        <span className="dash-row-name">{title}</span>
                        <span className="dash-row-preview">{previewOf(chat)}</span>
                      </span>
                      <span className="dash-row-side">
                        {stamp && <time className="dash-row-time">{stamp}</time>}
                        {(chat.unreadCount || 0) > 0 ? (
                          <span className="unread-badge">{chat.unreadCount}</span>
                        ) : (
                          <span className="dash-read" aria-label="Прочитано">✓</span>
                        )}
                      </span>
                      <span className="chat-chevron" aria-hidden="true">›</span>
                    </Link>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </section>

      <p className="dash-note">
        Чат не заменяет очную консультацию. При экстренных случаях пациенту следует обращаться по телефону 103 или 112.
      </p>
    </div>
  );
};

export default DashboardPage;
