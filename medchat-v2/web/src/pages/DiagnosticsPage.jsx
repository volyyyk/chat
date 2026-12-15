/**
 * LOOMED Trace: экран «Диагностика и Trace» (спецификация §4.1).
 *
 * Журнал читается с этого устройства и никуда не отправляется. Экспорт
 * показывает, что именно попадёт в файл, и выполняется только после
 * подтверждения: содержимое полей уже вычищено ядром журнала.
 */
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { auditEvents, getTraceLog, summarize } from '../services/trace';

const RESULT_LABEL = {
  ok: 'Успех',
  error: 'Ошибка',
  warning: 'Предупреждение',
};

const COMPONENT_LABEL = {
  api: 'Обмен с сервером',
  auth: 'Вход и сессия',
  message: 'Сообщения',
  file: 'Файлы',
  device: 'Устройства',
  ui: 'Интерфейс',
  app: 'Приложение',
};

const SEVERITY_LABEL = {
  critical: 'Критично',
  warning: 'Внимание',
};

const formatTime = (value) => {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '—';
  return (
    date.toLocaleDateString('ru-RU', { day: '2-digit', month: '2-digit' }) +
    ', ' +
    date.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit', second: '2-digit' })
  );
};

const componentLabel = (name) => COMPONENT_LABEL[name] || name || 'Приложение';

const download = (text, filename) => {
  const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
};

const DiagnosticsPage = () => {
  const [events, setEvents] = useState([]);
  const [query, setQuery] = useState('');
  const [component, setComponent] = useState('');
  const [result, setResult] = useState('');
  const [alphaMode, setAlphaMode] = useState(false);
  const [pendingExport, setPendingExport] = useState(null);
  const [notice, setNotice] = useState('');

  const log = useMemo(() => getTraceLog(), []);

  const reload = useCallback(() => {
    setEvents(log.list({ limit: 500 }));
  }, [log]);

  useEffect(() => {
    reload();
  }, [reload]);

  const components = useMemo(() => {
    const names = new Set(events.map((event) => event.component || 'app'));
    return [...names].sort();
  }, [events]);

  const visible = useMemo(
    () => log.list({ limit: 500, component, result, query }),
    [log, component, result, query, events],
  );

  const summary = useMemo(() => summarize(events), [events]);
  const findings = useMemo(() => auditEvents(events), [events]);

  const startExport = (format) => {
    const content = log.report({ format });
    setPendingExport({
      format,
      content,
      check: `Категория: ${component ? componentLabel(component) : 'все'}; ` +
        `результат: ${result ? RESULT_LABEL[result] || result : 'любой'}; ` +
        `поиск: ${query ? `«${query}»` : 'нет'}`,
    });
    setNotice('');
  };

  const confirmExport = () => {
    if (!pendingExport) return;
    const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
    download(
      pendingExport.content,
      `loomed-trace-${stamp}.${pendingExport.format === 'json' ? 'json' : 'txt'}`,
    );
    setNotice('Отчёт сохранён на устройство.');
    setPendingExport(null);
  };

  const clearJournal = () => {
    log.clear();
    reload();
    setPendingExport(null);
    setNotice('Журнал очищен на этом устройстве.');
  };

  return (
    <div>
      <div className="page-head">
        <div>
          <p className="eyebrow">LOOMED · ДИАГНОСТИКА</p>
          <h2>Диагностика и Trace</h2>
        </div>
        <p className="muted diag-head-status">
          {summary.total ? `Запись идёт · ${summary.total} событий` : 'Журнал пуст'}
        </p>
      </div>

      <p className="muted diag-lede">
        Журнал живёт только на этом устройстве: сообщения, файлы, пароли и ключи в него не
        попадают. Одна операция ищется по trace_id, а request_id совпадает с тем, что получил
        сервер.
      </p>

      {notice && (
        <div className="alert alert-info" role="status">
          {notice}
        </div>
      )}

      <div className="diag-stats">
        <div className="diag-stat">
          <span className="diag-stat-value">{summary.total}</span>
          <span className="diag-stat-label">Событий</span>
        </div>
        <div className="diag-stat">
          <span className="diag-stat-value diag-stat-error">{summary.errors}</span>
          <span className="diag-stat-label">Ошибок</span>
        </div>
        <div className="diag-stat">
          <span className="diag-stat-value diag-stat-warning">{summary.warnings}</span>
          <span className="diag-stat-label">Предупреждений</span>
        </div>
        <div className="diag-stat">
          <span className="diag-stat-value">{formatTime(summary.lastAt)}</span>
          <span className="diag-stat-label">Последнее событие</span>
        </div>
      </div>

      <h3 className="section-title">Проверка целостности</h3>
      {findings.length === 0 ? (
        <p className="muted diag-findings-empty">
          Несоответствий не найдено: подтверждения не опережают локальное сохранение, ошибки
          несут код.
        </p>
      ) : (
        <ul className="diag-findings">
          {findings.map((finding) => (
            <li key={`${finding.code}-${finding.traceId}`} className={`diag-finding diag-${finding.severity}`}>
              <span className="diag-finding-code">{SEVERITY_LABEL[finding.severity] || finding.severity}</span>
              <span>{finding.detail}</span>
              <button
                type="button"
                className="btn btn-ghost diag-trace-button"
                onClick={() => setQuery(finding.traceId)}
              >
                {finding.traceId}
              </button>
            </li>
          ))}
        </ul>
      )}

      <h3 className="section-title">Журнал событий</h3>
      <div className="card diag-toolbar">
        <label className="diag-field">
          <span>Поиск по trace_id</span>
          <input
            type="search"
            value={query}
            placeholder="trc_… или текст события"
            onChange={(event) => setQuery(event.target.value)}
          />
        </label>
        <label className="diag-field">
          <span>Категория</span>
          <select value={component} onChange={(event) => setComponent(event.target.value)}>
            <option value="">Все категории</option>
            {components.map((name) => (
              <option key={name} value={name}>
                {componentLabel(name)}
              </option>
            ))}
          </select>
        </label>
        <label className="diag-field">
          <span>Результат</span>
          <select value={result} onChange={(event) => setResult(event.target.value)}>
            <option value="">Любой</option>
            <option value="ok">Успех</option>
            <option value="warning">Предупреждение</option>
            <option value="error">Ошибка</option>
          </select>
        </label>
        <label className="diag-toggle">
          <input
            type="checkbox"
            checked={alphaMode}
            onChange={(event) => setAlphaMode(event.target.checked)}
          />
          <span>Расширенный режим</span>
        </label>
      </div>

      <div className="diag-actions">
        <button type="button" className="btn btn-primary" onClick={() => startExport('json')}>
          Экспорт JSON
        </button>
        <button type="button" className="btn" onClick={() => startExport('text')}>
          Экспорт для чтения
        </button>
        <button type="button" className="btn btn-danger" onClick={clearJournal}>
          Очистить журнал
        </button>
      </div>

      {pendingExport && (
        <div className="card diag-export" role="dialog" aria-label="Подтверждение экспорта">
          <h4 className="diag-export-title">Что попадёт в отчёт</h4>
          <p className="muted diag-export-check">{pendingExport.check}</p>
          <ul className="diag-export-list">
            <li>События журнала этого устройства: {events.length}</li>
            <li>Период: {summary.lastAt ? formatTime(events[0] && events[0].timestamp) + ' — ' + formatTime(summary.lastAt) : 'пусто'}</li>
            <li>Проверки целостности: {findings.length}</li>
            <li>Открытый текст сообщений, файлы, пароли и ключи не выгружаются</li>
          </ul>
          <pre className="diag-export-preview">{pendingExport.content.split('\n').slice(0, 8).join('\n')}</pre>
          <div className="diag-actions">
            <button type="button" className="btn btn-primary" onClick={confirmExport}>
              Подтвердить и скачать
            </button>
            <button type="button" className="btn" onClick={() => setPendingExport(null)}>
              Отмена
            </button>
          </div>
        </div>
      )}

      {visible.length === 0 ? (
        <div className="empty">
          <p className="empty-title">Пока нечего показать</p>
          <p className="empty-text">
            Событий с такими условиями нет. Отправьте сообщение или откройте чат — журнал
            наполнится сам, без отправки данных наружу.
          </p>
        </div>
      ) : (
        <ul className="diag-events">
          {visible
            .slice()
            .reverse()
            .map((event) => (
              <li key={event.eventId} className={`diag-event diag-${event.result || 'ok'}`}>
                <div className="diag-event-head">
                  <span className="diag-event-time">{formatTime(event.timestamp)}</span>
                  <span className="diag-event-type">{event.eventType}</span>
                  <span className="diag-event-result">{RESULT_LABEL[event.result] || event.result || '—'}</span>
                </div>
                <div className="diag-event-meta">
                  <span>{componentLabel(event.component)}</span>
                  {event.route && <span className="diag-mono">{event.route}</span>}
                  {event.durationMs !== undefined && <span>{event.durationMs} мс</span>}
                  {event.errorCode && <span className="diag-mono">{event.errorCode}</span>}
                  <button
                    type="button"
                    className="btn btn-ghost diag-trace-button"
                    onClick={() => setQuery(event.traceId)}
                  >
                    {event.traceId}
                  </button>
                </div>
                {alphaMode && (
                  <dl className="diag-event-detail">
                    <dt>request_id</dt>
                    <dd className="diag-mono">{event.requestId || '—'}</dd>
                    <dt>event_id</dt>
                    <dd className="diag-mono">{event.eventId}</dd>
                    <dt>device_id</dt>
                    <dd className="diag-mono">{event.deviceId || '—'}</dd>
                    <dt>account</dt>
                    <dd className="diag-mono">{event.accountRef || '—'}</dd>
                    <dt>policy</dt>
                    <dd className="diag-mono">{event.policyVersion || '—'}</dd>
                  </dl>
                )}
              </li>
            ))}
        </ul>
      )}
    </div>
  );
};

export default DiagnosticsPage;
