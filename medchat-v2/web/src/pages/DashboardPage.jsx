/**
 * Doctor dashboard: stats, recent chats, balance
 */
import React, { useState, useEffect, useCallback } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../services/api';
import { useAuth } from '../context/AuthContext';
import ThreadMark from '../components/ThreadMark';

const chatTitle = (chat) => chat.title || (chat.patient && chat.patient.fullName) || 'Пациент';

const stampOf = (chat) => {
  const raw = (chat.lastMessage && chat.lastMessage.createdAt) || chat.updatedAt || chat.createdAt;
  if (!raw) return '';
  const date = new Date(raw);
  if (Number.isNaN(date.getTime())) return '';
  const today = new Date();
  const sameDay = date.toDateString() === today.toDateString();
  return sameDay
    ? date.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })
    : date.toLocaleDateString('ru-RU', { day: '2-digit', month: 'short' });
};

const DashboardPage = () => {
  const { user } = useAuth();
  const isDoctor = user?.role === 'doctor';
  const [chats, setChats] = useState([]);
  const [balance, setBalance] = useState(null);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    try {
      const data = await api.get('/api/chats?limit=5');
      setChats((data.data || []).filter((c) => c.status !== 'deleted'));
      setError('');
    } catch (err) {
      setError(err.message);
    }
    if (!isDoctor) return;
    try {
      const bal = await api.get('/api/payments/doctor/balance');
      setBalance(bal.data || bal);
    } catch (err) {
      setBalance(null);
    }
  }, [isDoctor]);

  useEffect(() => { load(); }, [load]);

  const unread = chats.reduce((sum, chat) => sum + (chat.unreadCount || 0), 0);
  const balanceLabel = balance && balance.available != null ? balance.available + ' ₽' : '—';

  return (
    <div className="dash">
      <header className="dash-hero">
        <p className="eyebrow">ПЕРЕПИСКА О ЗДОРОВЬЕ</p>
        <h2 className="dash-title">{isDoctor ? 'Кабинет врача' : 'Ваша переписка'}</h2>
        <p className="dash-lede">
          {isDoctor
            ? 'Пациент видит только имя, тему и вложение. Переписка хранится на устройствах, а не в открытом виде на сервере.'
            : 'Врач отвечает в удобное время, а история разговора остаётся на вашем устройстве.'}
        </p>
      </header>
      {error && <div className="alert alert-error">{error}</div>}

      <div className="dash-stats">
        <div className="dash-stat">
          <span className="dash-stat-value">{chats.length}</span>
          <span className="dash-stat-label">активных чатов</span>
        </div>
        <div className="dash-stat">
          <span className="dash-stat-value">{unread}</span>
          <span className="dash-stat-label">непрочитанных</span>
        </div>
        {isDoctor && (
          <div className="dash-stat">
            <span className="dash-stat-value">{balanceLabel}</span>
            <span className="dash-stat-label">баланс (тестовый)</span>
          </div>
        )}
      </div>

      <section className="dash-section">
        <div className="dash-section-head">
          <h3 className="section-title">Последние чаты</h3>
          <Link to="/chats" className="dash-link">Все чаты</Link>
        </div>
        {chats.length === 0 ? (
          <div className="empty">
            <ThreadMark size={56} strands={5} label="" />
            <p className="empty-title">Пока нет переписки</p>
            <p className="empty-text">
              {isDoctor
                ? 'Пригласите пациента по QR — он подключится без регистрации и напишет в чат.'
                : 'Начните переписку с врачом — чат появится здесь.'}
            </p>
            {isDoctor && <Link to="/chats" className="btn btn-primary btn-small">Пригласить пациента</Link>}
          </div>
        ) : (
          <ul className="dash-list">
            {chats.map((chat) => {
              const stamp = stampOf(chat);
              const preview = chat.lastMessage ? chat.lastMessage.content || '' : 'Нет сообщений';
              return (
                <li key={chat.id}>
                  <Link to={'/chats/' + chat.id} className="dash-row">
                    <span className="dash-row-main">
                      <span className="dash-row-name">{chatTitle(chat)}</span>
                      <span className="dash-row-preview">{preview}</span>
                    </span>
                    <span className="dash-row-side">
                      {stamp && <time className="dash-row-time">{stamp}</time>}
                      {(chat.unreadCount || 0) > 0 && <span className="unread-badge">{chat.unreadCount}</span>}
                    </span>
                  </Link>
                </li>
              );
            })}
          </ul>
        )}
      </section>

      <p className="dash-note">
        Чат не заменяет очную консультацию. При экстренных случаях пациенту следует обращаться по телефону 103 или 112.
      </p>
    </div>
  );
};

export default DashboardPage;
