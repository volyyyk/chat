/**
 * Записи к врачу (web-клиент, паритет с мобильным AppointmentsScreen).
 *
 * Контракт сервера:
 *   GET  /api/appointments/my?limit=100        { success, data: Appointment[] }
 *   POST /api/appointments/:id/confirm         (врач)
 *   POST /api/appointments/:id/complete        (врач)
 *   POST /api/appointments/:id/cancel          (врач и пациент)
 */
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { api } from '../services/api';
import ThreadMark from '../components/ThreadMark';

const TYPE_LABEL = {
  in_person: 'В клинике',
  online: 'Онлайн',
  home_visit: 'На дому',
  consultation: 'Консультация',
};

const STATUS_LABEL = {
  pending: 'Ожидает подтверждения',
  confirmed: 'Подтверждена',
  completed: 'Завершена',
  cancelled: 'Отменена',
  rescheduled: 'Перенесена',
  no_show: 'Неявка',
  deleted: 'Удалена',
};

const personName = (role) => (a) => {
  const ref = a && a[role];
  const u = ref && ref.user;
  return [u && u.lastName, u && u.firstName, u && u.middleName].filter(Boolean).join(' ') || '—';
};

const doctorName = personName('doctor');
const patientName = personName('patient');

const formatDate = (value) => {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleDateString('ru-RU', {
    weekday: 'short',
    day: '2-digit',
    month: 'long',
    hour: '2-digit',
    minute: '2-digit',
  });
};

const isActive = (a) => !['cancelled', 'completed', 'deleted'].includes(a.status);

const AppointmentsPage = () => {
  const [items, setItems] = useState([]);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busyId, setBusyId] = useState(null);

  const load = useCallback(async () => {
    setIsLoading(true);
    setError('');
    try {
      const res = await api.get('/api/appointments/my?limit=100');
      setItems((res && (res.data || res.appointments)) || []);
    } catch (err) {
      setError(err.message || 'Не удалось загрузить записи');
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => { load(); }, [load]);

  const act = useCallback(async (appointment, action, okText) => {
    setBusyId(appointment.id);
    setError('');
    setNotice('');
    try {
      await api.post('/api/appointments/' + appointment.id + '/' + action);
      setNotice(okText);
      await load();
    } catch (err) {
      setError(err.message || 'Действие не выполнено');
    } finally {
      setBusyId(null);
    }
  }, [load]);

  const { upcoming, past } = useMemo(() => {
    const now = Date.now();
    const sorted = [...items].sort(
      (a, b) => new Date(a.startTime) - new Date(b.startTime),
    );
    return {
      upcoming: sorted.filter((a) => isActive(a) && new Date(a.startTime).getTime() >= now),
      past: sorted.filter((a) => !isActive(a) || new Date(a.startTime).getTime() < now).reverse(),
    };
  }, [items]);

  const AppointmentCard = ({ a, showActions }) => (
    <div className="card">
      <h3>{formatDate(a.startTime)}</h3>
      <div className="card-row"><span>Тип</span><span>{TYPE_LABEL[a.type] || a.type || '—'}</span></div>
      <div className="card-row"><span>Врач</span><span>{doctorName(a)}</span></div>
      <div className="card-row"><span>Пациент</span><span>{patientName(a)}</span></div>
      <div className="card-row"><span>Статус</span><span>{STATUS_LABEL[a.status] || a.status}</span></div>
      {a.patientNote ? (
        <div className="card-row"><span>Жалоба</span><span>{a.patientNote}</span></div>
      ) : null}
      {showActions ? (
        <div className="card-actions">
          {a.status === 'pending' ? (
            <button
              type="button"
              className="btn btn-primary btn-small"
              disabled={busyId === a.id}
              onClick={() => act(a, 'confirm', 'Запись подтверждена')}
            >
              Подтвердить
            </button>
          ) : null}
          {a.status === 'confirmed' ? (
            <button
              type="button"
              className="btn btn-secondary btn-small"
              disabled={busyId === a.id}
              onClick={() => act(a, 'complete', 'Приём завершён')}
            >
              Завершить
            </button>
          ) : null}
          <button
            type="button"
            className="btn btn-ghost btn-small"
            disabled={busyId === a.id}
            onClick={() => act(a, 'cancel', 'Запись отменена')}
          >
            Отменить
          </button>
        </div>
      ) : null}
    </div>
  );

  return (
    <div>
      <div className="page-head">
        <div>
          <p className="eyebrow">РАСПИСАНИЕ</p>
          <h2>Записи к врачу</h2>
        </div>
        <button type="button" className="btn btn-secondary" onClick={load} disabled={isLoading}>
          Обновить
        </button>
      </div>

      {error ? (
        <div className="alert alert-error" role="alert">
          {error}{' '}
          <button type="button" className="btn btn-ghost" onClick={load}>Повторить</button>
        </div>
      ) : null}
      {notice ? <div className="alert alert-success" role="status">{notice}</div> : null}

      {isLoading ? (
        <div className="card"><ThreadMark /> <span>Загрузка запис…</span></div>
      ) : (
        <>
          <h3 className="section-title">Предстоящие</h3>
          {upcoming.length ? (
            upcoming.map((a) => <AppointmentCard key={a.id} a={a} showActions />)
          ) : (
            <div className="card">
              <p>Предстоящих записей нет. Пациент может записаться из мобильного приложения.</p>
            </div>
          )}

          <h3 className="section-title">История</h3>
          {past.length ? (
            past.map((a) => <AppointmentCard key={a.id} a={a} showActions={false} />)
          ) : (
            <div className="card"><p>Прошлых записей нет.</p></div>
          )}
        </>
      )}
    </div>
  );
};

export default AppointmentsPage;
