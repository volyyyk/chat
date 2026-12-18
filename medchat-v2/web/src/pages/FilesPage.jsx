/**
 * Files: list, sort by time/name, search, upload (3-day retention warning)
 */
import React, { useState, useEffect, useCallback } from 'react';
import { useSearchParams, useNavigate } from 'react-router-dom';
import { api } from '../services/api';
import ThreadMark from '../components/ThreadMark';

const formatSize = (bytes) => {
  if (!bytes && bytes !== 0) return '';
  if (bytes < 1024) return bytes + ' Б';
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' КБ';
  return (bytes / 1024 / 1024).toFixed(1) + ' МБ';
};

const fileTitle = (file) => file.originalFilename || file.originalName || file.name || (file.isEncrypted ? 'Зашифрованный файл' : 'Файл');

const FilesPage = () => {
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();
  const chatId = searchParams.get('chatId');
  const [files, setFiles] = useState([]);
  const [sortBy, setSortBy] = useState('time');
  const [search, setSearch] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const load = useCallback(async () => {
    try {
      const query = [];
      if (chatId) query.push('chatId=' + chatId);
      if (search) query.push('search=' + encodeURIComponent(search));
      const data = await api.get('/api/files' + (query.length ? '?' + query.join('&') : ''));
      setFiles(data.data || []);
      setError('');
    } catch (err) {
      setError(err.message);
    }
  }, [chatId, search]);

  useEffect(() => {
    const t = setTimeout(load, 300);
    return () => clearTimeout(t);
  }, [load]);

  const sorted = () => {
    const copy = [...files];
    if (sortBy === 'name') {
      copy.sort((a, b) => fileTitle(a).localeCompare(fileTitle(b), 'ru'));
    } else {
      copy.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
    }
    return copy;
  };

  const handleDelete = async (file) => {
    if (!window.confirm('Удалить файл ' + fileTitle(file) + '?')) return;
    try {
      await api.delete('/api/files/' + file.id);
      setNotice('Файл удалён');
      load();
    } catch (err) {
      setError(err.message);
    }
  };

  const items = sorted();

  return (
    <div className="files-page">
      <div className="page-head">
        <div>
          <p className="eyebrow">ВЛОЖЕНИЯ</p>
          <h1>Файлы {chatId ? 'пациента' : ''}</h1>
          <p className="muted page-head-note">
            {items.length ? items.length + ' вложений' : 'Пока пусто'} · хранятся 3 дня, затем удаляются с релея
          </p>
        </div>
      </div>
      {error && <div className="alert alert-error">{error}</div>}
      {notice && <div className="alert alert-success">{notice}</div>}

      <p className="files-note">
        <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M12 3.5 5 6v6c0 4 3 7 7 8.5 4-1.5 7-4.5 7-8.5V6l-7-2.5Z" />
        </svg>
        <span>
          Вложения шифруются на устройстве по чанкам (MCF2) и расшифровываются в браузере: сервер получает только шифртекст.
          Отправка файла — кнопкой «Файл» в чате.
        </span>
      </p>

      <div className="file-toolbar">
        <input
          className="search-input"
          type="search"
          placeholder="Поиск по названию…"
          aria-label="Поиск по названию файла"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
        <button className="btn btn-secondary" onClick={() => setSortBy(sortBy === 'time' ? 'name' : 'time')}>
          Сортировка: {sortBy === 'time' ? 'по времени' : 'по названию'}
        </button>
        <button className="btn btn-secondary" type="button" onClick={() => navigate(chatId ? '/chats/' + chatId : '/chats')}>
          Прикрепить файл в чате
        </button>
      </div>

      {items.length === 0 ? (
        <div className="files-empty">
          <ThreadMark size={64} strands={5} label="" />
          <p className="files-empty-title">Вложений нет</p>
          <p className="files-empty-text">
            Файлы, которыми обмениваются врач и пациент, появятся здесь с датой и сроком хранения.
          </p>
        </div>
      ) : (
        <ul className="files-grid">
          {items.map((file) => (
            <li key={file.id} className="file-card">
              <span className="file-card-icon" aria-hidden="true">
                <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M14 3.5H7.5v17h9V6.5L14 3.5Zm0 0V6.5h2.5" />
                </svg>
              </span>
              <div className="file-card-body">
                <p className="file-card-name">{fileTitle(file)}</p>
                <p className="file-card-meta">
                  <span>{formatSize(file.size) || 'размер неизвестен'}</span>
                  <span>{file.category || 'без категории'}</span>
                  {file.isEncrypted && <span className="message-tag">зашифрован</span>}
                </p>
                <p className="file-card-dates">
                  <span>загружен {file.createdAt ? new Date(file.createdAt).toLocaleDateString('ru-RU') : '—'}</span>
                  <span>удалится {file.expiresAt ? new Date(file.expiresAt).toLocaleDateString('ru-RU') : '—'}</span>
                </p>
              </div>
              <button className="file-card-delete" type="button" onClick={() => handleDelete(file)}>
                Удалить
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
};

export default FilesPage;
