/**
 * Оператор клиники: подтверждение врачей.
 *
 * Использует существующий серверный контракт:
 *   GET  /api/clinics/:id/doctors?verified=false|true
 *   POST /api/clinics/:id/doctors/:doctorId/verify  { verified, notes }
 * Право решать остаётся на сервере (isClinicAdmin + владение клиникой);
 * страница только показывает очередь и отправляет решение.
 */
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { api } from '../services/api';
import ThreadMark from '../components/ThreadMark';
import { specialtyLabel } from '../utils/doctorSpecialty';

const isOperator = (user) =>
  !!(user && (user.role === 'clinic_admin' || user.role === 'system_admin'));

const doctorName = (d) => {
  const u = d.user || {};
  return [u.lastName, u.firstName, u.middleName].filter(Boolean).join(' ') || 'Без имени';
};

// A doctor who picked "Другое" is shown by the title they typed — the reviewer
// has to judge that title, not the word "Другое".
const doctorSpecialty = (d) => {
  if (d.customSpecialty) return `Другое — ${d.customSpecialty}`;
  if (d.specialtyDetails && d.specialtyDetails.name) return d.specialtyDetails.name;
  if (d.category) return specialtyLabel(d.category, d.customSpecialty);
  return 'Специальность не указана';
};

const DoctorRow = ({ doctor, mode, onDecide, busyId }) => {
  const [notes, setNotes] = useState('');
  const [showNotes, setShowNotes] = useState(false);
  const busy = busyId === doctor.id;

  const decide = (verified) => {
    // Отказ без объяснения оставляет врача в неведении: требуем причину.
    if (!verified && notes.trim().length < 3) {
      setShowNotes(true);
      return;
    }
    onDecide(doctor, verified, notes.trim());
  };

  return (
    <li className="chat-list-item review-row" style={{ textDecoration: 'none', color: 'inherit' }}>
      <div className="info">
        <div className="name">{doctorName(doctor)}</div>
        <div className="last">
          {doctorSpecialty(doctor)}
          {doctor.user && doctor.user.email ? ' · ' + doctor.user.email : ''}
          {mode === 'verified' && doctor.verificationDate
            ? ' · подтверждён ' + new Date(doctor.verificationDate).toLocaleDateString('ru-RU')
            : ''}
        </div>
        {mode === 'verified' && doctor.verificationNotes && (
          <div className="last muted">Заметка: {doctor.verificationNotes}</div>
        )}
        {showNotes && (
          <div style={{ marginTop: 8 }}>
            <label className="muted" htmlFor={'notes-' + doctor.id} style={{ display: 'block', fontSize: 13 }}>
              Причина отказа (врач её увидит)
            </label>
            <textarea
              id={'notes-' + doctor.id}
              className="input"
              style={{ width: '100%', minHeight: 64, marginTop: 4 }}
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              placeholder="Например: документ о специализации не приложен"
            />
          </div>
        )}
      </div>
      {mode === 'pending' ? (
        <div className="review-actions">
          <button
            type="button"
            className="btn btn-primary btn-small"
            disabled={busy}
            onClick={() => decide(true)}
            aria-label={'Подтвердить врача ' + doctorName(doctor)}
          >
            Подтвердить
          </button>
          <button
            type="button"
            className="btn btn-ghost btn-small"
            disabled={busy}
            onClick={() => decide(false)}
            aria-label={'Отклонить заявку врача ' + doctorName(doctor)}
          >
            Отклонить
          </button>
        </div>
      ) : (
        <button
          type="button"
          className="btn btn-ghost btn-small"
          disabled={busy}
          onClick={() => onDecide(doctor, false, notes.trim() || 'Подтверждение отозвано администратором')}
          aria-label={'Отозвать подтверждение врача ' + doctorName(doctor)}
        >
          Отозвать
        </button>
      )}
    </li>
  );
};

const DoctorReviewPage = () => {
  const [me, setMe] = useState(null);
  const [clinic, setClinic] = useState(null);
  const [pending, setPending] = useState([]);
  const [verified, setVerified] = useState([]);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busyId, setBusyId] = useState(null);

  const load = useCallback(async () => {
    setIsLoading(true);
    setError('');
    try {
      const meData = await api.get('/api/users/me');
      const user = (meData && meData.data) || meData;
      setMe(user);
      const clinicData = user && (user.clinic || (user.doctorProfile && user.doctorProfile.clinic));
      setClinic(clinicData || null);
      if (!clinicData || !clinicData.id) {
        setPending([]);
        setVerified([]);
        return;
      }
      const base = '/api/clinics/' + clinicData.id + '/doctors?limit=50';
      const [pendingRes, verifiedRes] = await Promise.all([
        api.get(base + '&verified=false'),
        api.get(base + '&verified=true'),
      ]);
      setPending((pendingRes.data || []).filter((d) => !d.verified));
      setVerified((verifiedRes.data || []).filter((d) => d.verified));
    } catch (err) {
      setError(err.message || 'Не удалось загрузить заявки');
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => { load(); }, [load]);

  const decide = useCallback(async (doctor, verifiedFlag, notes) => {
    if (!clinic || !clinic.id) return;
    setBusyId(doctor.id);
    setError('');
    setNotice('');
    try {
      await api.post(
        '/api/clinics/' + clinic.id + '/doctors/' + doctor.id + '/verify',
        { verified: verifiedFlag, notes: notes || undefined }
      );
      setNotice(
        verifiedFlag
          ? 'Врач «' + doctorName(doctor) + '» подтверждён и допущен к работе'
          : 'Заявка врача «' + doctorName(doctor) + '» отклонена'
      );
      await load();
    } catch (err) {
      setError(err.message || 'Не удалось сохранить решение');
    } finally {
      setBusyId(null);
    }
  }, [clinic, load]);

  const operator = useMemo(() => isOperator(me), [me]);

  if (!isLoading && me && !operator) {
    return (
      <div>
        <div className="page-head">
          <div>
            <p className="eyebrow">ПОДТВЕРЖДЕНИЕ ВРАЧЕЙ</p>
            <h1>Оператор клиники</h1>
          </div>
        </div>
        <div className="alert alert-error" role="alert">
          Раздел доступен администратору клиники. Ваша роль — {me.role || 'неизвестна'}.
        </div>
      </div>
    );
  }

  return (
    <div>
      <div className="page-head">
        <div>
          <p className="eyebrow">ПОДТВЕРЖДЕНИЕ ВРАЧЕЙ</p>
          <h1>Оператор клиники</h1>
        </div>
        <p className="muted" style={{ margin: 0, fontSize: 13 }}>
          {clinic && clinic.name ? clinic.name : 'Клиника не определена'}
        </p>
      </div>

      {error && <div className="alert alert-error" role="alert">{error}</div>}
      {notice && <div className="alert alert-info" role="status">{notice}</div>}

      {isLoading ? (
        <div className="card" style={{ display: 'flex', justifyContent: 'center', padding: 24 }}>
          <ThreadMark size={48} strands={5} label="Загружаем заявки" />
        </div>
      ) : (
        <>
          <h3 className="section-title">Ожидают решения{pending.length ? ' · ' + pending.length : ''}</h3>
          <div className="card" style={{ padding: pending.length === 0 ? 8 : 0 }}>
            {pending.length === 0 ? (
              <div className="empty" style={{ border: 'none', background: 'transparent' }}>
                <ThreadMark size={48} strands={4} label="" />
                <p className="empty-title">Новых заявок нет</p>
                <p className="empty-text">
                  Врачи, зарегистрировавшиеся по коду клиники, появятся здесь на проверку.
                </p>
              </div>
            ) : (
              <ul style={{ listStyle: 'none', margin: 0, padding: 0 }}>
                {pending.map((d) => (
                  <DoctorRow key={d.id} doctor={d} mode="pending" onDecide={decide} busyId={busyId} />
                ))}
              </ul>
            )}
          </div>

          <h3 className="section-title">Подтверждённые врачи{verified.length ? ' · ' + verified.length : ''}</h3>
          <div className="card" style={{ padding: verified.length === 0 ? 8 : 0 }}>
            {verified.length === 0 ? (
              <p className="muted" style={{ padding: 12, margin: 0 }}>Пока никто не подтверждён.</p>
            ) : (
              <ul style={{ listStyle: 'none', margin: 0, padding: 0 }}>
                {verified.map((d) => (
                  <DoctorRow key={d.id} doctor={d} mode="verified" onDecide={decide} busyId={busyId} />
                ))}
              </ul>
            )}
          </div>
        </>
      )}
    </div>
  );
};

export default DoctorReviewPage;
