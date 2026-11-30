/**
 * Chats list with search
 */
import React, { useState, useEffect, useCallback } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../services/api';
import { useAuth } from '../context/AuthContext';

const ChatsPage = () => {
  const [chats, setChats] = useState([]);
  const [search, setSearch] = useState('');
  const [error, setError] = useState('');

  const { user } = useAuth();
  const isDoctor = !!(user && user.role === 'doctor');
  const [invite, setInvite] = useState(null);
  const [inviteError, setInviteError] = useState('');
  const [inviteBusy, setInviteBusy] = useState(false);
  const [connectValue, setConnectValue] = useState('');
  const [connectError, setConnectError] = useState('');

  // Пациент/гость: добавить врача (в том числе второго) по ссылке-приглашению.
  const goConnect = () => {
    const v = connectValue.trim();
    const m = v.match(/token=([0-9a-fA-F]{64})/) || v.match(/^([0-9a-fA-F]{64})$/);
    if (!m) {
      setConnectError('Вставьте ссылку-приглашение целиком или токен (64 символа).');
      return;
    }
    // /connect публичный: там превью врача, согласие (152-ФЗ) и вход.
    window.location.href = '/connect?token=' + m[1];
  };

  const createInvite = async () => {
    setInviteBusy(true);
    setInviteError('');
    try {
      const data = await api.post('/api/chats/invites', { expiresInDays: 7 });
      setInvite(data);
    } catch (err) {
      setInviteError(err.message);
    } finally {
      setInviteBusy(false);
    }
  };


  // Скачать QR-картинкой: пациент без камеры открывает файл на телефоне и
  // выбирает его в приложении (галерея) — токен разбирается офлайн.
  const downloadInvite = (inv) => {
    const qrImage = typeof inv?.qrImage === 'string' ? inv.qrImage : '';
    if (!/^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(qrImage)) {
      setInviteError('Не удалось подготовить безопасное изображение QR-кода. Создайте приглашение заново.');
      return;
    }
    const link = document.createElement('a');
    link.href = qrImage;
    link.download = 'medchat-invite-' + (typeof inv?.token === 'string' ? inv.token.slice(0, 8) : Date.now()) + '.png';
    link.rel = 'noopener';
    document.body.appendChild(link);
    link.click();
    link.remove();
  };

  // Распечатать QR-приглашение. Данные API вставляются только через
  // textContent/DOM properties: document.write с именем врача или URL
  // создавал XSS в отдельном окне печати.
  const printInvite = (inv) => {
    const qrImage = typeof inv?.qrImage === 'string' ? inv.qrImage : '';
    if (!/^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(qrImage)) {
      setInviteError('Не удалось подготовить безопасное изображение QR-кода. Создайте приглашение заново.');
      return;
    }

    const w = window.open('', '_blank', 'popup,width=640,height=800');
    if (!w) {
      setInviteError('Разрешите всплывающие окна, чтобы распечатать приглашение.');
      return;
    }
    w.opener = null;

    const doc = w.document;
    doc.title = 'QR-приглашение';
    doc.documentElement.lang = 'ru';
    const style = doc.createElement('style');
    style.textContent = [
      'body{font-family:-apple-system,BlinkMacSystemFont,Segoe UI,Arial,sans-serif;text-align:center;padding:32px;color:#1c1c1e}',
      'main{max-width:520px;margin:0 auto}',
      'img{display:block;width: min(360px, 100%);height:auto;margin:24px auto}',
      '.url{overflow-wrap:anywhere;font-size:12px;color:#636366}',
      '.expiry{font-size:12px;color:#636366}',
      '@media print{body{padding:12mm}}'
    ].join('');
    doc.head.appendChild(style);

    const main = doc.createElement('main');
    const heading = doc.createElement('h2');
    heading.textContent = 'Приглашение в чат';
    main.appendChild(heading);

    const doctorName = inv?.doctor?.fullName;
    if (typeof doctorName === 'string' && doctorName.trim()) {
      const doctor = doc.createElement('p');
      doctor.textContent = doctorName;
      main.appendChild(doctor);
    }

    const image = doc.createElement('img');
    image.alt = 'QR-код приглашения MedChat';
    image.width = 360;
    image.height = 360;
    image.src = qrImage;
    main.appendChild(image);

    const url = doc.createElement('p');
    url.className = 'url';
    url.textContent = typeof inv?.inviteUrl === 'string' ? inv.inviteUrl : '';
    main.appendChild(url);

    const expiry = doc.createElement('p');
    expiry.className = 'expiry';
    const expiryDate = new Date(inv?.expiresAt);
    expiry.textContent = Number.isNaN(expiryDate.getTime())
      ? 'Срок действия приглашения указан в приложении'
      : 'Действует до: ' + expiryDate.toLocaleString('ru-RU');
    main.appendChild(expiry);

    doc.body.replaceChildren(main);
    w.focus();
    w.print();
  };

  const load = useCallback(async () => {
    try {
      const data = await api.get('/api/chats?limit=50' + (search ? '&search=' + encodeURIComponent(search) : ''));
      setChats(data.data || []);
    } catch (err) {
      setError(err.message);
    }
  }, [search]);

  useEffect(() => {
    const t = setTimeout(load, 300);
    return () => clearTimeout(t);
  }, [load]);

  return (
    <div>
      <h2>Чаты</h2>
      {error && <div className="alert alert-error">{error}</div>}

      <div className="file-toolbar">
        <input
          className="search-input"
          placeholder="Поиск по пациентам..."
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
        {isDoctor && (
          <button className="btn btn-primary" onClick={createInvite} disabled={inviteBusy}>
            {inviteBusy ? 'Создаём...' : 'Пригласить пациента по QR'}
          </button>
        )}
      </div>

      {isDoctor && inviteError && <div className="alert alert-error">{inviteError}</div>}

      {isDoctor && invite && (
        <div className="card" style={{ marginBottom: 16 }}>
          <h3 style={{ marginTop: 0 }}>Приглашение создано</h3>
          <p className="muted" style={{ fontSize: 14 }}>
            Покажите QR-код пациенту или скачайте картинку и отправьте её в мессенджер:
            пациент откроет фото в приложении MedChat (галерея вместо камеры), даст согласие
            на обработку персональных данных и сразу попадёт в чат с вами, без регистрации.
          </p>
          <img src={invite.qrImage} alt="QR-код приглашения" width={220} height={220} style={{ display: 'block' }} />
          <p style={{ wordBreak: 'break-all', fontSize: 13 }}>{invite.inviteUrl}</p>
          <p className="muted" style={{ fontSize: 13 }}>
            Действует до: {new Date(invite.expiresAt).toLocaleString('ru-RU')}
          </p>
          <button className="btn btn-secondary" onClick={() => printInvite(invite)}>Распечатать QR</button>{' '}
          <button className="btn btn-secondary" onClick={() => downloadInvite(invite)}>Скачать QR-файл</button>{' '}
          <button className="btn" onClick={() => setInvite(null)}>Закрыть</button>
        </div>
      )}

      {!isDoctor && (
        <div className="card" style={{ marginBottom: 16 }}>
          <h3 style={{ marginTop: 0 }}>Добавить врача</h3>
          <p className="muted" style={{ fontSize: 14 }}>
            Вставьте ссылку-приглашение от врача (или отсканируйте QR-код камерой
            телефона). Врачей может быть несколько: каждый добавляется отдельно.
          </p>
          {connectError && <div className="alert alert-error">{connectError}</div>}
          <div className="file-toolbar">
            <input
              className="search-input"
              placeholder="Ссылка-приглашение или токен"
              value={connectValue}
              onChange={(e) => { setConnectValue(e.target.value); setConnectError(''); }}
            />
            <button className="btn btn-primary" onClick={goConnect}>Подключиться</button>
          </div>
        </div>
      )}

      <div className="card" style={{ padding: 0 }}>
        {chats.length === 0 && <div style={{ padding: 20 }} className="muted">Ничего не найдено</div>}
        {chats.map((chat) => (
          <Link key={chat.id} to={'/chats/' + chat.id} className="chat-list-item" style={{ textDecoration: 'none', color: 'inherit' }}>
            <div className="info">
              <div className="name">{chat.title || (chat.patient && chat.patient.fullName) || 'Пациент'}</div>
              <div className="last">{chat.lastMessage ? (chat.lastMessage.content || (chat.lastMessage.metadata && chat.lastMessage.metadata.e2e ? '🔒 Сообщение зашифровано' : '')) : 'Нет сообщений'}</div>
            </div>
            {(chat.unreadCount || 0) > 0 && <span className="unread-badge">{chat.unreadCount}</span>}
          </Link>
        ))}
      </div>
    </div>
  );
};

export default ChatsPage;
