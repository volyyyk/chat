/**
 * Chats list with search
 */
import React, { useState, useEffect, useCallback } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../services/api';
import { useAuth } from '../context/AuthContext';
import ThreadMark from '../components/ThreadMark';
import {
  ensureRegisteredKey,
  decryptEnvelope,
  getEnvelope,
  isRatchetPayload,
  parseFileMessageContent,
} from '../services/e2eCrypto';

const cleanName = (value) =>
  String(value || '')
    .replace(/\uFFFD/g, '')
    .replace(/[\u0000-\u001F\u007F-\u009F]/g, '')
    .replace(/\s+/g, ' ')
    .trim();

const initialsOf = (name) => {
  const parts = cleanName(name).split(/\s+/).filter(Boolean).slice(0, 2);
  return parts.map((part) => part[0].toUpperCase()).join('') || '?';
};

const chatPreview = (chat, decrypted) => {
  const text = (decrypted || chat.lastMessageText || (chat.lastMessage && chat.lastMessage.content) || '').trim();
  if (text) return text;
  if (chat.lastMessage || chat.lastMessageAt) return 'Зашифрованное сообщение';
  return 'Нет сообщений';
};

// Превью E2E-сообщения расшифровывается на этом устройстве: сервер отдаёт
// только конверт. Плашка остаётся лишь если конверт адресован другому
// устройству или ключ этого браузера ещё не создан.
const decryptPreviews = async (rows, myUserId) => {
  const out = {};
  if (!myUserId) return out;
  await Promise.all((rows || []).map(async (chat) => {
    const last = chat.lastMessage;
    if (!last || !last.isEncrypted) return;
    const env = getEnvelope(last);
    if (!env) return;
    if (env.alg !== 'x25519-box') return;
    if (!env.boxes || !env.boxes[myUserId]) return;
    try {
      const plain = await decryptEnvelope(env, myUserId);
      if (typeof plain !== 'string' || !plain) return;
      if (isRatchetPayload(plain)) {
        out[chat.id] = 'Защищённое сообщение (Double Ratchet)';
        return;
      }
      const file = parseFileMessageContent(plain);
      out[chat.id] = file ? file.text : plain;
    } catch (e) {
      // Не расшифровалось — показываем честную плашку из chatPreview.
    }
  }));
  return out;
};

const formatChatTime = (iso) => {
  const date = iso ? new Date(iso) : null;
  if (!date || isNaN(date.getTime())) return '';
  const now = new Date();
  const sameDay = date.toDateString() === now.toDateString();
  if (sameDay) {
    return date.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
  }
  const days = (now - date) / 86400000;
  if (days < 7) return date.toLocaleDateString('ru-RU', { weekday: 'short' });
  return date.toLocaleDateString('ru-RU', { day: '2-digit', month: '2-digit' });
};

const ChatsPage = () => {
  const [chats, setChats] = useState([]);
  const [previews, setPreviews] = useState({});
  const [search, setSearch] = useState('');
  const [loading, setLoading] = useState(true);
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
      'body{font-family:Georgia,serif;text-align:center;padding:32px;color:#1B211F;background:#F7F4EF}',
      'main{max-width:520px;margin:0 auto}',
      'img{display:block;width: min(360px, 100%);height:auto;margin:24px auto}',
      '.url{overflow-wrap:anywhere;font-size:12px;color:#636A62}',
      '.expiry{font-size:12px;color:#636A62}',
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
    image.alt = 'QR-код приглашения Loomed';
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
      const rows = data.data || [];
      setChats(rows);
      setPreviews({});
      const myId = user && user.id ? String(user.id) : '';
      // Ключ устройства обязан существовать ДО расшифровки превью: иначе на
      // новом браузере список навсегда показывает «зашифрованное сообщение»,
      // хотя ключ создаётся чуть позже.
      if (myId) {
        await ensureRegisteredKey(myId).catch(() => {});
      }
      decryptPreviews(rows, myId)
        .then((map) => setPreviews(map))
        .catch(() => {});
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }, [search, user]);

  useEffect(() => {
    const t = setTimeout(load, 300);
    return () => clearTimeout(t);
  }, [load]);

  return (
    <div>
      <div className="list-head">
        <div className="list-head-text">
          <p className="eyebrow">ПЕРЕПИСКА</p>
          <h2>{isDoctor ? 'Чаты с пациентами' : 'Переписка с врачом'}</h2>
          <p className="list-sub">Сервер не хранит содержимое переписки</p>
        </div>
        <div className="list-tools">
          <span className="search-wrap">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" aria-hidden="true" focusable="false">
              <circle cx="10.5" cy="10.5" r="6.5" />
              <path d="m15.5 15.5 4.5 4.5" />
            </svg>
            <input
              className="search-input"
              aria-label="Поиск по переписке"
              placeholder={isDoctor ? 'Поиск по пациентам…' : 'Поиск по врачам…'}
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          </span>
          {isDoctor && (
            <button className="btn btn-primary" onClick={createInvite} disabled={inviteBusy}>
              {inviteBusy ? 'Создаём…' : 'Пригласить по QR'}
            </button>
          )}
        </div>
      </div>
      {error && <div className="alert alert-error">{error}</div>}

      {isDoctor && inviteError && <div className="alert alert-error">{inviteError}</div>}

      {isDoctor && invite && (
        <div className="card" style={{ marginBottom: 16 }}>
          <h3 style={{ marginTop: 0 }}>Приглашение создано</h3>
          <p className="muted" style={{ fontSize: 14 }}>
            Покажите QR-код пациенту или скачайте картинку и отправьте её в мессенджер:
            пациент откроет фото в приложении Loomed (галерея вместо камеры), даст согласие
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

      <div className="card">
        <div className="chat-list chat-list-page">
        {loading && chats.length === 0 && (
          <div aria-hidden="true">
            <div className="skeleton skeleton-row" />
            <div className="skeleton skeleton-row" />
            <div className="skeleton skeleton-row" />
          </div>
        )}
        {!loading && chats.length === 0 && (
          <div className="empty" style={{ border: 'none', background: 'transparent' }}>
            <ThreadMark size={56} strands={5} label="" />
            <p className="empty-title">{search ? 'Ничего не найдено' : 'Пока нет переписки'}</p>
            <p className="empty-text">
              {search
                ? 'Проверьте написание имени или очистите поиск.'
                : isDoctor
                  ? 'Создайте приглашение по QR — пациент подключится без регистрации и напишет вам первым.'
                  : 'Вставьте ссылку-приглашение от врача в блоке выше, и переписка появится здесь.'}
            </p>
            {isDoctor && !search && (
              <button className="btn btn-primary btn-small" onClick={createInvite} disabled={inviteBusy}>
                {inviteBusy ? 'Создаём…' : 'Создать приглашение'}
              </button>
            )}
          </div>
        )}
        {chats.map((chat) => {
          // Для врача собеседник — пациент, для пациента/гостя — врач.
          const counterpart = isDoctor
            ? (chat.patient && chat.patient.user && chat.patient.user.fullName) || (chat.patient && chat.patient.fullName)
            : (chat.doctor && chat.doctor.user && chat.doctor.user.fullName) || (chat.doctor && chat.doctor.fullName);
          const title = cleanName(counterpart) || cleanName(chat.title) || 'Пациент';
          const time = formatChatTime(chat.lastMessageAt || (chat.lastMessage && chat.lastMessage.createdAt));
          return (
            <Link key={chat.id} to={'/chats/' + chat.id} className="chat-list-item">
              <span className="chat-avatar" aria-hidden="true">{initialsOf(title)}</span>
              <div className="info">
                <div className="name">{title}</div>
                <div className="last">{chatPreview(chat, previews[chat.id])}</div>
              </div>
              <div className="meta">
                {time && <span className="chat-time">{time}</span>}
                {(chat.unreadCount || 0) > 0 && <span className="unread-badge">{chat.unreadCount}</span>}
              </div>
              <span className="chat-chevron" aria-hidden="true">›</span>
            </Link>
          );
        })}
        </div>
      </div>
    </div>
  );
};

export default ChatsPage;
