/**
 * Показатели здоровья (RPM и носимые устройства): ручной ввод, импорт
 * экспорта часов/трекера и сводка с отметками отклонений.
 *
 * Контракт сервера:
 *   GET    /api/vitals?limit=100          { success, data: Vital[] }
 *   POST   /api/vitals                    { type, value, secondaryValue?, unit?, recordedAt? }
 *   POST   /api/vitals/import             { source, samples: [...] }
 *   GET    /api/vitals/summary            { success, data: { latest, counts, flagged } }
 */
import React, { useCallback, useEffect, useState } from 'react';
import { api } from '../services/api';

const TYPE_LABEL = {
  heart_rate: 'Пульс',
  blood_pressure: 'Давление',
  oxygen_saturation: 'Сатурация',
  temperature: 'Температура',
  glucose: 'Глюкоза',
  weight: 'Вес',
  steps: 'Шаги',
  sleep_minutes: 'Сон, мин',
  respiratory_rate: 'ЧДД',
};

const FLAG_LABEL = {
  normal: 'Норма',
  low: 'Низко',
  high: 'Высоко',
  critical: 'Критично',
};

const TYPE_OPTIONS = Object.keys(TYPE_LABEL);

const fmt = (value, digits) => {
  const n = Number(value);
  if (!Number.isFinite(n)) return '—';
  return digits ? n.toFixed(digits) : String(n);
};

const VitalsPage = () => {
  const [items, setItems] = useState([]);
  const [summary, setSummary] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [type, setType] = useState('heart_rate');
  const [value, setValue] = useState('');
  const [secondary, setSecondary] = useState('');
  const [busy, setBusy] = useState(false);
  const [importText, setImportText] = useState('');
  const [importSource, setImportSource] = useState('manual');
  const [importBusy, setImportBusy] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const [list, sum] = await Promise.all([
        api.get('/api/vitals?limit=100'),
        api.get('/api/vitals/summary'),
      ]);
      const listData = list && list.data;
      setItems(Array.isArray(listData) ? listData : (listData && listData.items) || []);
      setSummary((sum && sum.data) || null);
    } catch (err) {
      setError(err.message || 'Не удалось загрузить показатели');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { load(); }, [load]);

  const addVital = async (event) => {
    event.preventDefault();
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const body = { type, value: Number(value) };
      if (type === 'blood_pressure') body.secondaryValue = Number(secondary);
      await api.post('/api/vitals', body);
      setValue('');
      setSecondary('');
      setNotice('Показатель сохранён');
      await load();
    } catch (err) {
      setError(err.message || 'Не удалось сохранить показатель');
    } finally {
      setBusy(false);
    }
  };

  const importWearable = async (event) => {
    event.preventDefault();
    setImportBusy(true);
    setError('');
    setNotice('');
    try {
      let payload;
      try {
        payload = JSON.parse(importText);
      } catch (err) {
        throw new Error('Некорректный JSON экспорта');
      }
      const samples = Array.isArray(payload) ? payload : payload.samples;
      const res = await api.post('/api/vitals/import', { source: importSource, samples });
      setNotice(`Импортировано: ${(res && res.imported) || (res && res.data && res.data.imported) || 0}`);
      setImportText('');
      await load();
    } catch (err) {
      setError(err.message || 'Не удалось импортировать данные');
    } finally {
      setImportBusy(false);
    }
  };

  const removeVital = async (id) => {
    setError('');
    try {
      await api.delete('/api/vitals/' + encodeURIComponent(id));
      await load();
    } catch (err) {
      setError(err.message || 'Не удалось удалить показатель');
    }
  };

  return (
    <div>
      <div className="page-head">
        <div>
          <p className="eyebrow">ЗДОРОВЬЕ</p>
          <h1>Показатели здоровья</h1>
        </div>
        <button type="button" className="btn btn-secondary" onClick={load} disabled={loading}>
          Обновить
        </button>
      </div>

      {error ? (
        <div className="alert alert-error" role="alert">{error}</div>
      ) : null}
      {notice ? <div className="alert alert-success" role="status">{notice}</div> : null}

      {summary ? (
        <div className="grid" style={{ marginBottom: 16 }}>
          {(summary.latest || []).slice(0, 6).map((v) => (
            <div className="card" key={v.type}>
              <div className="muted">{TYPE_LABEL[v.type] || v.type}</div>
              <div className="stat-value">
                {fmt(v.value, v.type === 'temperature' || v.type === 'glucose' ? 1 : 0)}
                {v.secondaryValue != null ? ' / ' + fmt(v.secondaryValue) : ''} {v.unit || ''}
              </div>
              <div className="muted">{FLAG_LABEL[v.flag] || v.flag || ''}</div>
            </div>
          ))}
        </div>
      ) : null}

      <div className="card" style={{ marginBottom: 16 }}>
        <h3 style={{ marginTop: 0 }}>Добавить показатель</h3>
        <form onSubmit={addVital}>
          <div className="row">
            <label htmlFor="vital-type" className="muted">Тип</label>
            <select id="vital-type" value={type} onChange={(e) => setType(e.target.value)}>
              {TYPE_OPTIONS.map((t) => (
                <option key={t} value={t}>{TYPE_LABEL[t]}</option>
              ))}
            </select>
            <label htmlFor="vital-value" className="muted">Значение</label>
            <input
              id="vital-value"
              type="number"
              step="0.1"
              value={value}
              onChange={(e) => setValue(e.target.value)}
              required
              style={{ maxWidth: 140 }}
            />
            {type === 'blood_pressure' ? (
              <>
                <label htmlFor="vital-secondary" className="muted">Диастолическое</label>
                <input
                  id="vital-secondary"
                  type="number"
                  value={secondary}
                  onChange={(e) => setSecondary(e.target.value)}
                  required
                  style={{ maxWidth: 140 }}
                />
              </>
            ) : null}
            <button type="submit" className="btn btn-primary" disabled={busy}>
              {busy ? 'Сохраняем…' : 'Сохранить'}
            </button>
          </div>
        </form>
      </div>

      <div className="card" style={{ marginBottom: 16 }}>
        <h3 style={{ marginTop: 0 }}>Импорт с носимого устройства</h3>
        <p className="muted" style={{ fontSize: 14 }}>
          Вставьте JSON-экспорт (массив или {'{"samples": [...]}'}). Поддерживаются пульс,
          давление, сатурация, температура, глюкоза, вес, шаги, сон и ЧДД; единицы
          конвертируются автоматически.
        </p>
        <form onSubmit={importWearable}>
          <div className="row">
            <label htmlFor="import-source" className="muted">Источник</label>
            <select id="import-source" value={importSource} onChange={(e) => setImportSource(e.target.value)}>
              <option value="manual">Файл</option>
              <option value="apple">Apple Health</option>
              <option value="google_fit">Google Fit</option>
              <option value="health_connect">Health Connect</option>
            </select>
          </div>
          <textarea
            rows={5}
            aria-label="JSON экспорта"
            value={importText}
            onChange={(e) => setImportText(e.target.value)}
            placeholder='[{"type":"heart_rate","value":72},{"type":"sleep_minutes","value":420}]'
          />
          <div className="row" style={{ marginTop: 12 }}>
            <button type="submit" className="btn btn-secondary" disabled={importBusy || !importText.trim()}>
              {importBusy ? 'Импортируем…' : 'Импортировать'}
            </button>
          </div>
        </form>
      </div>

      <h3 className="section-title">История измерений</h3>
      {loading ? (
        <div className="card"><span>Загрузка…</span></div>
      ) : items.length === 0 ? (
        <div className="card"><p>Показателей пока нет.</p></div>
      ) : (
        <div className="card">
          {items.map((v) => (
            <div className="card-row" key={v.id}>
              <span className="label">
                {TYPE_LABEL[v.type] || v.type}
                {v.recordedAt ? ' · ' + new Date(v.recordedAt).toLocaleString('ru-RU') : ''}
              </span>
              <span className="row">
                {fmt(v.value, 1)}{v.secondaryValue != null ? ' / ' + fmt(v.secondaryValue) : ''} {v.unit || ''}
                {' · '}{FLAG_LABEL[v.flag] || v.flag || '—'}
                <button
                  type="button"
                  className="btn btn-ghost btn-small"
                  onClick={() => removeVital(v.id)}
                  aria-label="Удалить показатель"
                >
                  Удалить
                </button>
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
};

export default VitalsPage;
