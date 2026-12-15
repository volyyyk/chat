/**
 * Doctor dashboard: stats, recent chats, balance
 */
import React, { useState, useEffect, useCallback } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../services/api';
import { useAuth } from '../context/AuthContext';
import ThreadMark from '../components/ThreadMark';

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

  return (
    <div>
      <div className="page-head">
        <div>
          <p className="eyebrow">ПЕРЕПИСКА</p>
          <h2>{isDoctor ? 'Кабинет врача' : 'Ваша переписка'}</h2>
        </div>
        <p className="muted" style={{ margin: 0, fontSize: 13 }}>
          Переписка хранится на устройствах
        </p>
      </div>
      {error && <div className="alert alert-error">{error}</div>}

      <div className="grid">
        <div className="card">
          <div className="muted">Активных чатов</div>
          <div className="stat-value">{chats.length}</div>
        </div>
        {isDoctor && (
          <div className="card">
            <div className="muted">Баланс (тестовый)</div>
            <div className="stat-value">
              {balance ? (balance.available != null ? balance.available + ' ₽' : '—') : '—'}
            </div>
          </div>
        )}
      </div>

      <h3 className="section-title">Последние чаты</h3>
      <div className="card" style={{ padding: chats.length === 0 ? 8 : 0 }}>
        {chats.length === 0 && (
          <div className="empty" style={{ border: 'none', background: 'transparent' }}>
            <ThreadMark size={56} strands={5} label="" />
            <p className="empty-title">Пока нет переписки</p>
            <p className="empty-text">
              {isDoctor
                ? 'Пригласите пациента по QR — он подключится без регистрации и напишет в чат.'
                : 'Начните переписку с врачом — чат появится здесь.'}
            </p>
            {isDoctor && <Link to="/chats" className="btn btn-primary btn-small">Пригласить пациента</Link>}
          </div>
        )}
        {chats.map((chat) => (
          <Link key={chat.id} to={'/chats/' + chat.id} className="chat-list-item" style={{ textDecoration: 'none', color: 'inherit' }}>
            <div className="info">
              <div className="name">{chat.title || (chat.patient && chat.patient.fullName) || 'Пациент'}</div>
              <div className="last">{chat.lastMessage ? (chat.lastMessage.content || '') : 'Нет сообщений'}</div>
            </div>
            {(chat.unreadCount || 0) > 0 && <span className="unread-badge">{chat.unreadCount}</span>}
          </Link>
        ))}
      </div>

      <div className="alert alert-info">
        Чат не заменяет очную консультацию. При экстренных случаях пациенту
        следует обращаться по телефону 103 или 112.
      </div>
    </div>
  );
};

export default DashboardPage;
