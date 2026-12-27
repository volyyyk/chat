/**
 * Chats list with search
 */
import React, { useState, useEffect, useCallback, useRef } from 'react';
import { Link } from 'react-router-dom';
import { io } from 'socket.io-client';
import { WS_URL } from '../config';
import { api, getToken } from '../services/api';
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
  const [reloadKey, setReloadKey] = useState(0);
  const loadSeq = useRef(0);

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
    link.download = 'loomed-invite-' + (typeof inv?.token === 'string' ? inv.token.slice(0, 8) : Date.now()) + '.png';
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
    const rootStyle = window.getComputedStyle(document.documentElement);
    const token = (name) => rootStyle.getPropertyValue(name).trim();
    const style = doc.createElement('style');
    style.textContent = [
      `body{font-family:${token('--font-display')};text-align:center;padding:32px;color:${token('--text')};background:${token('--bg')}}`,
      'main{max-width:520px;margin:0 auto}',
      'img{display:block;width: min(360px, 100%);height:auto;margin:24px auto}',
      `.url{overflow-wrap:anywhere;font-size:12px;color:${token('--text-muted')}}`,
      `.expiry{font-size:12px;color:${token('--text-muted')}}`,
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
    void reloadKey;
    const seq = ++loadSeq.current;
    setLoading(true);
    setError('');
    let watchdog;
    try {
      const data = await Promise.race([
        api.get('/api/chats?limit=50' + (search ? '&search=' + encodeURIComponent(search) : '')),
        new Promise((_, reject) => {
          watchdog = setTimeout(() => reject(new Error('Сервер не ответил вовремя. Попробуйте ещё раз.')), 10000);
        }),
      ]);
      clearTimeout(watchdog);
      if (seq !== loadSeq.current) return;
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
        .then((map) => {
          if (seq === loadSeq.current) setPreviews(map);
        })
        .catch(() => {});
    } catch (err) {
      clearTimeout(watchdog);
      if (seq !== loadSeq.current) return;
      setError(err.message || 'Не удалось загрузить переписку');
      setChats([]);
    } finally {
      if (seq === loadSeq.current) setLoading(false);
    }
  }, [search, user, reloadKey]);

  useEffect(() => {
    const t = setTimeout(load, 300);
    return () => clearTimeout(t);
  }, [load]);

  // Живое обновление списка: сокет ловит новое сообщение, удаление и
  // слияние чатов и перечитывает список без ручного «Обновить».
  useEffect(() => {
    let timer;
    const refresh = () => {
      clearTimeout(timer);
      timer = setTimeout(() => setReloadKey((k) => k + 1), 400);
    };
    const socket = io(WS_URL, { auth: { token: getToken() }, withCredentials: true });
    ["newMessage", "chatUpdated", "chatMerged", "messageDeletedEverywhere"].forEach((event) => {
      socket.on(event, refresh);
    });
    const onVisible = () => {
      if (document.visibilityState === "visible") refresh();
    };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("focus", refresh);
    return () => {
      clearTimeout(timer);
      socket.disconnect();
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", refresh);
    };
  }, []);

  const showSkeleton = loading && chats.length === 0;

  return (
    <div className="chats-page">
      <div className="list-head">
        <div className="list-head-text">
          <p className="eyebrow">ПЕРЕПИСКА</p>
          <h1>{isDoctor ? 'Чаты с пациентами' : 'Переписка с врачом'}</h1>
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
              type="search"
              inputMode="search"
              enterKeyHint="search"
              aria-label="Поиск по переписке"
              placeholder={isDoctor ? 'Поиск по пациентам…' : 'Поиск по врачам…'}
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
            {search && (
              <button
                type="button"
                className="search-clear"
                aria-label="Очистить поиск"
                onClick={() => setSearch('')}
              >
                ×
              </button>
            )}
          </span>
          {isDoctor && (
            <button className="btn btn-primary list-invite-btn" onClick={createInvite} disabled={inviteBusy}>
              {inviteBusy ? 'Создаём…' : 'Пригласить по QR'}
            </button>
          )}
        </div>
      </div>
      <p className="list-count" aria-live="polite">
        {loading && chats.length > 0
          ? 'Обновляем список…'
          : !error && !showSkeleton
            ? (search ? 'Найдено: ' : 'Переписок: ') + chats.length
            : ''}
      </p>
      {error && (
        <div className="alert alert-error list-error" role="alert">
          <span className="list-error-text">Не удалось загрузить переписку: {error}</span>
          <button type="button" className="btn btn-secondary btn-small" onClick={() => setReloadKey((k) => k + 1)}>
            Повторить
          </button>
        </div>
      )}

      {isDoctor && inviteError && <div className="alert alert-error">{inviteError}</div>}

      {isDoctor && invite && (
        <div className="card invite-panel">
          <div className="invite-panel-head">
            <h3>Приглашение создано</h3>
            <button className="btn btn-small invite-close" type="button" onClick={() => setInvite(null)}>Закрыть</button>
          </div>
          <p className="muted invite-text">
            Покажите QR-код пациенту или скачайте картинку и отправьте её в мессенджер:
            пациент откроет фото в приложении Loomed (галерея вместо камеры), даст согласие
            на обработку персональных данных и сразу попадёт в чат с вами, без регистрации.
          </p>
          <div className="invite-body">
            <img src={invite.qrImage} alt="QR-код приглашения" width={200} height={200} />
            <div className="invite-info">
              <p className="invite-url">{invite.inviteUrl}</p>
              <p className="muted invite-expiry">
                Действует до: {new Date(invite.expiresAt).toLocaleString('ru-RU')}
              </p>
              <div className="invite-actions">
                <button className="btn btn-secondary btn-small" onClick={() => printInvite(invite)}>Распечатать QR</button>
                <button className="btn btn-secondary btn-small" onClick={() => downloadInvite(invite)}>Скачать QR-файл</button>
              </div>
            </div>
          </div>
        </div>
      )}

      {!isDoctor && (
        <div className="card connect-panel">
          <h3>Добавить врача</h3>
          <p className="muted">
            Вставьте ссылку-приглашение от врача (или отсканируйте QR-код камерой
            телефона). Врачей может быть несколько: каждый добавляется отдельно.
          </p>
          {connectError && <div className="alert alert-error">{connectError}</div>}
          <div className="file-toolbar">
            <input
              className="search-input"
              placeholder="Ссылка-приглашение или токен"
              aria-label="Ссылка-приглашение или токен"
              value={connectValue}
              onChange={(e) => { setConnectValue(e.target.value); setConnectError(''); }}
            />
            <button className="btn btn-primary" onClick={goConnect}>Подключиться</button>
          </div>
        </div>
      )}

      <div className="card list-card">
        <div className="chat-list chat-list-page" aria-busy={loading ? 'true' : 'false'}>
        {showSkeleton && (
          <div className="skeleton-list" role="status" aria-label="Загружаем переписку">
            {[0, 1, 2, 3].map((i) => (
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
        {!loading && !error && chats.length === 0 && (
          <div className="empty">
            <ThreadMark size={52} strands={5} label="" />
            <p className="empty-title">{search ? 'Ничего не найдено' : 'Пока нет переписки'}</p>
            <p className="empty-text">
              {search
                ? 'Проверьте написание имени или очистите поиск — список вернётся к полной переписке.'
                : isDoctor
                  ? 'Создайте приглашение по QR — пациент подключится без регистрации и напишет вам первым.'
                  : 'Вставьте ссылку-приглашение от врача в блоке выше, и переписка появится здесь.'}
            </p>
            {search ? (
              <button className="btn btn-secondary btn-small" type="button" onClick={() => setSearch('')}>
                Очистить поиск
              </button>
            ) : isDoctor ? (
              <button className="btn btn-primary btn-small" onClick={createInvite} disabled={inviteBusy}>
                {inviteBusy ? 'Создаём…' : 'Создать приглашение'}
              </button>
            ) : null}
          </div>
        )}
        {error && chats.length === 0 && (
          <div className="empty list-empty-error">
            <ThreadMark size={44} strands={4} label="" />
            <p className="empty-title">Переписка не загрузилась</p>
            <p className="empty-text">Проверьте соединение и попробуйте ещё раз. Сообщения не потеряны — они на сервере.</p>
            <button type="button" className="btn btn-primary btn-small" onClick={() => setReloadKey((k) => k + 1)}>
              Повторить загрузку
            </button>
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
                {(chat.unreadCount || 0) > 0 && (
                  <span className="unread-badge" aria-label={'Непрочитанных: ' + chat.unreadCount}>{chat.unreadCount}</span>
                )}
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
