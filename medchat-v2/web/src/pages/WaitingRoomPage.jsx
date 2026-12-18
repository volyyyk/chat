/**
 * Виртуальная приёмная: пациент встаёт в очередь и описывает причину
 * обращения (сервер автоматически сортирует по правилам triage), врач или
 * администратор клиники видит очередь и вызывает пациента.
 *
 * Контракт сервера:
 *   POST  /api/waiting-room/join        { reason, symptoms?, clinicId?, doctorId? }
 *   GET   /api/waiting-room/my          { success, data: Entry | null }
 *   GET   /api/waiting-room/queue       { success, data: { items, count } }  (staff)
 *   POST  /api/waiting-room/:id/call    (staff)
 *   PATCH /api/waiting-room/:id/status  { status: in_consultation|completed|cancelled }
 */
import React, { useCallback, useEffect, useState } from 'react';
import { api } from '../services/api';
import { useAuth } from '../context/AuthContext';

const LEVEL_LABEL = {
  emergency: 'Экстренно',
  urgent: 'Срочно',
  semi_urgent: 'Полу-срочно',
  routine: 'Планово',
};

const STATUS_LABEL = {
  waiting: 'Ожидает',
  called: 'Вызван',
  in_consultation: 'На приёме',
  completed: 'Завершён',
  cancelled: 'Отменён',
};

const STAFF_ROLES = ['doctor', 'clinic_admin', 'system_admin'];

const WaitingRoomPage = () => {
  const { user } = useAuth();
  const isStaff = STAFF_ROLES.includes(user && user.role);
  const isPatient = Boolean(user && user.patientId) || (user && user.role === 'patient');

  const [reason, setReason] = useState('');
  const [joinBusy, setJoinBusy] = useState(false);
  const [myEntry, setMyEntry] = useState(null);
  const [queue, setQueue] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      if (isStaff) {
        const res = await api.get('/api/waiting-room/queue');
        setQueue((res && res.data && res.data.items) || []);
      } else if (isPatient) {
        const res = await api.get('/api/waiting-room/my');
        setMyEntry((res && res.data) || null);
      }
    } catch (err) {
      setError(err.message || 'Не удалось загрузить очередь');
    } finally {
      setLoading(false);
    }
  }, [isStaff, isPatient]);

  useEffect(() => { load(); }, [load]);

  const join = async (event) => {
    event.preventDefault();
    setJoinBusy(true);
    setError('');
    setNotice('');
    try {
      const res = await api.post('/api/waiting-room/join', { reason: reason.trim() });
      setMyEntry((res && res.data) || null);
      setReason('');
      setNotice('Вы в очереди');
    } catch (err) {
      setError(err.message || 'Не удалось встать в очередь');
    } finally {
      setJoinBusy(false);
    }
  };

  const changeStatus = async (id, status) => {
    setError('');
    setNotice('');
    try {
      await api.patch('/api/waiting-room/' + encodeURIComponent(id) + '/status', { status });
      await load();
    } catch (err) {
      setError(err.message || 'Не удалось обновить статус');
    }
  };

  const callPatient = async (id) => {
    setError('');
    try {
      await api.post('/api/waiting-room/' + encodeURIComponent(id) + '/call', {});
      await load();
    } catch (err) {
      setError(err.message || 'Не удалось вызвать пациента');
    }
  };

  const renderEntry = (entry, staffView = false) => {
    const triage = (entry && entry.triage) || {};
    return (
      <div className="card" key={entry.id} style={{ marginBottom: 12 }}>
        <div className="row">
          <span className="label">№{entry.position || '—'}</span>
          <strong>{reason ? entry.reason : entry.reason}</strong>
          <span className="muted">{LEVEL_LABEL[triage.level] || triage.level || ''}</span>
          <span className="muted">{STATUS_LABEL[entry.status] || entry.status}</span>
        </div>
        {triage.requiresImmediateCare ? (
          <div className="alert alert-error" role="alert" style={{ marginTop: 8 }}>
            {triage.recommendedAction || 'Требуется немедленная помощь'}
          </div>
        ) : null}
        {staffView ? (
          <div className="row" style={{ marginTop: 10 }}>
            {entry.status === 'waiting' ? (
              <button type="button" className="btn btn-primary btn-small" onClick={() => callPatient(entry.id)}>
                Вызвать
              </button>
            ) : null}
            {['waiting', 'called'].includes(entry.status) ? (
              <button type="button" className="btn btn-secondary btn-small" onClick={() => changeStatus(entry.id, 'in_consultation')}>
                Начать приём
              </button>
            ) : null}
            {entry.status === 'in_consultation' ? (
              <button type="button" className="btn btn-secondary btn-small" onClick={() => changeStatus(entry.id, 'completed')}>
                Завершить
              </button>
            ) : null}
            {['waiting', 'called'].includes(entry.status) ? (
              <button type="button" className="btn btn-ghost btn-small" onClick={() => changeStatus(entry.id, 'cancelled')}>
                Отменить
              </button>
            ) : null}
          </div>
        ) : null}
      </div>
    );
  };

  return (
    <div>
      <div className="page-head">
        <div>
          <p className="eyebrow">ПРИЁМ ОНЛАЙН</p>
          <h1>Виртуальная приёмная</h1>
        </div>
        <button type="button" className="btn btn-secondary" onClick={load} disabled={loading}>
          Обновить
        </button>
      </div>

      <p className="muted" style={{ fontSize: 14 }}>
        Очередь сортируется автоматически по описанным жалобам; сортировка не является
        диагнозом. При экстренных симптомах звоните 103 или 112.
      </p>

      {error ? <div className="alert alert-error" role="alert">{error}</div> : null}
      {notice ? <div className="alert alert-success" role="status">{notice}</div> : null}

      {isStaff ? (
        loading ? (
          <div className="card"><span>Загрузка…</span></div>
        ) : queue.length === 0 ? (
          <div className="card"><p>Очередь пуста.</p></div>
        ) : (
          queue.map((entry) => renderEntry(entry, true))
        )
      ) : (
        <>
          {myEntry ? (
            <>
              <h3 className="section-title">Моя запись</h3>
              {renderEntry(myEntry, false)}
              {['waiting', 'called'].includes(myEntry.status) ? (
                <button
                  type="button"
                  className="btn btn-ghost btn-small"
                  onClick={() => changeStatus(myEntry.id, 'cancelled')}
                >
                  Отменить запись
                </button>
              ) : null}
            </>
          ) : (
            <div className="card">
              <h3 style={{ marginTop: 0 }}>Встать в очередь</h3>
              <form onSubmit={join}>
                <label htmlFor="wr-reason">Причина обращения</label>
                <textarea
                  id="wr-reason"
                  rows={3}
                  value={reason}
                  onChange={(e) => setReason(e.target.value)}
                  placeholder="Опишите жалобы: например, температура 38.5 и боль в горле третий день"
                  required
                />
                <div className="row" style={{ marginTop: 12 }}>
                  <button type="submit" className="btn btn-primary" disabled={joinBusy}>
                    {joinBusy ? 'Отправляем…' : 'Встать в очередь'}
                  </button>
                </div>
              </form>
            </div>
          )}
        </>
      )}
    </div>
  );
};

export default WaitingRoomPage;
