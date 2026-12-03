/**
 * Files: list, sort by time/name, search, upload (3-day retention warning)
 */
import React, { useState, useEffect, useCallback } from 'react';
import { useSearchParams } from 'react-router-dom';
import { api } from '../services/api';

const formatSize = (bytes) => {
  if (!bytes && bytes !== 0) return '';
  if (bytes < 1024) return bytes + ' Б';
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' КБ';
  return (bytes / 1024 / 1024).toFixed(1) + ' МБ';
};

const FilesPage = () => {
  const [searchParams] = useSearchParams();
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
      copy.sort((a, b) => (a.originalName || a.name || '').localeCompare(b.originalName || b.name || '', 'ru'));
    } else {
      copy.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
    }
    return copy;
  };

  const handleDelete = async (file) => {
    if (!window.confirm('Удалить файл ' + (file.originalName || file.name) + '?')) return;
    try {
      await api.delete('/api/files/' + file.id);
      load();
    } catch (err) {
      setError(err.message);
    }
  };

  return (
    <div>
      <h2>Файлы {chatId ? 'пациента' : ''}</h2>
      {error && <div className="alert alert-error">{error}</div>}
      {notice && <div className="alert alert-success">{notice}</div>}

      <div className="alert alert-warning">
        Веб-клиент пока не поддерживает безопасную E2E-загрузку и расшифровку файлов.
        Для отправки и открытия медицинских вложений используйте мобильный клиент.
        Веб-загрузка отключена, чтобы не передавать файлы серверу в открытом виде.
      </div>

      <div className="file-toolbar">
        <input
          className="search-input"
          placeholder="Поиск по названию..."
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
        <button className="btn btn-secondary" onClick={() => setSortBy(sortBy === 'time' ? 'name' : 'time')}>
          Сортировка: {sortBy === 'time' ? 'по времени' : 'по названию'}
        </button>
        <button className="btn btn-secondary" type="button" disabled title="E2E-загрузка файлов в веб-клиенте ещё не реализована">
          Загрузка недоступна в веб-клиенте
        </button>
      </div>

      <div className="card">
        <table className="table">
          <thead>
            <tr>
              <th>Название</th>
              <th>Размер</th>
              <th>Категория</th>
              <th>Загружен</th>
              <th>Удалится</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            {sorted().map((file) => (
              <tr key={file.id}>
                <td>{file.isEncrypted ? 'Зашифрованный файл' : (file.originalFilename || file.originalName || file.name)}</td>
                <td>{formatSize(file.size)}</td>
                <td>{file.category || '—'}</td>
                <td>{file.createdAt ? new Date(file.createdAt).toLocaleString('ru-RU') : ''}</td>
                <td>{file.expiresAt ? new Date(file.expiresAt).toLocaleDateString('ru-RU') : '—'}</td>
                <td>
                  {file.isEncrypted ? (
                    <span className="muted">Откройте в мобильном чате</span>
                  ) : (
                    <a className="btn btn-secondary btn-small" style={{ display: 'inline-block' }}
                       href={api.getDownloadUrl('/api/files/' + file.id + '/download')} target="_blank" rel="noreferrer">
                      Скачать
                    </a>
                  )}{' '}
                  <button className="btn btn-secondary btn-small" style={{ color: 'var(--error)' }} onClick={() => handleDelete(file)}>
                    Удалить
                  </button>
                </td>
              </tr>
            ))}
            {files.length === 0 && (
              <tr><td colSpan="6" className="muted" style={{ textAlign: 'center', padding: 24 }}>Файлов нет</td></tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
};

export default FilesPage;
