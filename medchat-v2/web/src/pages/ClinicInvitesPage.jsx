/**
 * Клиника: выдача QR-приглашения пациенту (Seamless Access).
 *
 * Контракт сервера:
 *   GET    /api/clinics/:id/guest-invites
 *   POST   /api/clinics/:id/guest-invites            { doctorId, expiresInDays }
 *   DELETE /api/clinics/:id/guest-invites/:inviteId
 *
 * QR не содержит персональных данных: только случайный токен, который
 * сервер сопоставляет с врачом и клиникой. После погашения токен
 * перестаёт действовать, а гостевая сессия живёт ограниченный срок.
 */
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { api } from '../services/api';
import ThreadMark from '../components/ThreadMark';

const isOperator = (user) =>
  !!(user && (user.role === 'clinic_admin' || user.role === 'system_admin'));

const STATUS_LABEL = {
  active: 'Действует',
  used: 'Погашено',
  revoked: 'Отозвано',
  expired: 'Истекло',
};

const doctorName = (d) => {
  const u = (d && d.user) || {};
  return [u.lastName, u.firstName, u.middleName].filter(Boolean).join(' ') || 'Без имени';
};

const formatDate = (value) => {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleDateString('ru-RU', { day: '2-digit', month: 'long' }) +
    ', ' + date.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
};

const ClinicInvitesPage = () => {
  const [me, setMe] = useState(null);
  const [clinic, setClinic] = useState(null);
  const [doctors, setDoctors] = useState([]);
  const [invites, setInvites] = useState([]);
  const [doctorId, setDoctorId] = useState('');
  const [days, setDays] = useState('7');
  const [issued, setIssued] = useState(null);
  const [isLoading, setIsLoading] = useState(true);
  const [isIssuing, setIsIssuing] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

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
        setDoctors([]);
        setInvites([]);
        return;
      }
      const [doctorsRes, invitesRes] = await Promise.all([
        api.get('/api/clinics/' + clinicData.id + '/doctors?limit=50'),
        api.get('/api/clinics/' + clinicData.id + '/guest-invites'),
      ]);
      const list = (doctorsRes.data || []).filter((d) => d.verified);
      setDoctors(list);
      setDoctorId((current) => current || (list[0] ? list[0].id : ''));
      setInvites((invitesRes && invitesRes.invites) || []);
    } catch (err) {
      setError(err.message || 'Не удалось загрузить приглашения');
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => { load(); }, [load]);

  const issue = useCallback(async () => {
    if (!clinic || !clinic.id || !doctorId) return;
    setIsIssuing(true);
    setError('');
    setNotice('');
    try {
      const res = await api.post('/api/clinics/' + clinic.id + '/guest-invites', {
        doctorId,
        expiresInDays: Number(days) || 7,
      });
      setIssued(res);
      setNotice('Приглашение создано. Предыдущий QR для этого врача больше не действует.');
      await load();
    } catch (err) {
      setError(err.message || 'Не удалось создать приглашение');
      setIssued(null);
    } finally {
      setIsIssuing(false);
    }
  }, [clinic, doctorId, days, load]);

  const revoke = useCallback(async (invite) => {
    if (!clinic || !clinic.id) return;
    setError('');
    setNotice('');
    try {
      await api.delete('/api/clinics/' + clinic.id + '/guest-invites/' + invite.id);
      setNotice('Приглашение отозвано. QR больше не открывает чат.');
      if (issued && issued.inviteId === invite.id) setIssued(null);
      await load();
    } catch (err) {
      setError(err.message || 'Не удалось отозвать приглашение');
    }
  }, [clinic, issued, load]);

  const copyLink = useCallback(async () => {
    if (!issued) return;
    try {
      await navigator.clipboard.writeText(issued.inviteUrl);
      setNotice('Ссылка скопирована');
    } catch (err) {
      setError('Браузер не разрешил копирование — выделите ссылку вручную');
    }
  }, [issued]);

  const operator = useMemo(() => isOperator(me), [me]);

  if (!isLoading && me && !operator) {
    return (
      <div>
        <div className="page-head">
          <div>
            <p className="eyebrow">ПРИГЛАШЕНИЯ ПАЦИЕНТАМ</p>
            <h2>Доступ к переписке</h2>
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
          <p className="eyebrow">ПРИГЛАШЕНИЯ ПАЦИЕНТАМ</p>
          <h2>Доступ к переписке</h2>
        </div>
        <p className="muted" style={{ margin: 0, fontSize: 13 }}>
          {clinic && clinic.name ? clinic.name : 'Клиника не определена'}
        </p>
      </div>

      <p className="muted" style={{ maxWidth: '62ch', marginTop: 0 }}>
        Пациент сканирует QR и сразу открывает чат со своим врачом — без пароля и установки
        приложения. В QR нет ни имени, ни диагноза: только одноразовый токен, который сервер
        связывает с врачом и клиникой.
      </p>

      {error && <div className="alert alert-error" role="alert">{error}</div>}
      {notice && <div className="alert alert-info" role="status">{notice}</div>}

      {isLoading ? (
        <div className="card" style={{ display: 'flex', justifyContent: 'center', padding: 24 }}>
          <ThreadMark size={48} strands={5} label="Загружаем приглашения" />
        </div>
      ) : (
        <>
          <h3 className="section-title">Новое приглашение</h3>
          <div className="card">
            {doctors.length === 0 ? (
              <div className="empty" style={{ border: 'none', background: 'transparent' }}>
                <ThreadMark size={48} strands={4} label="" />
                <p className="empty-title">Нет подтверждённых врачей</p>
                <p className="empty-text">
                  Приглашение выдаётся на конкретного врача. Сначала подтвердите врача в разделе
                  «Подтверждение врачей».
                </p>
              </div>
            ) : (
              <form
                className="invite-form"
                onSubmit={(event) => { event.preventDefault(); issue(); }}
                style={{ display: 'flex', flexWrap: 'wrap', gap: 12, alignItems: 'flex-end' }}
              >
                <div style={{ flex: '1 1 240px', minWidth: 0 }}>
                  <label htmlFor="invite-doctor" className="muted" style={{ display: 'block', fontSize: 13, marginBottom: 4 }}>
                    Врач
                  </label>
                  <select
                    id="invite-doctor"
                    className="input"
                    style={{ width: '100%' }}
                    value={doctorId}
                    onChange={(event) => setDoctorId(event.target.value)}
                  >
                    {doctors.map((doctor) => (
                      <option key={doctor.id} value={doctor.id}>{doctorName(doctor)}</option>
                    ))}
                  </select>
                </div>
                <div style={{ flex: '0 0 150px' }}>
                  <label htmlFor="invite-days" className="muted" style={{ display: 'block', fontSize: 13, marginBottom: 4 }}>
                    Срок, дней
                  </label>
                  <select
                    id="invite-days"
                    className="input"
                    style={{ width: '100%' }}
                    value={days}
                    onChange={(event) => setDays(event.target.value)}
                  >
                    <option value="1">1 день</option>
                    <option value="7">7 дней</option>
                    <option value="30">30 дней</option>
                    <option value="90">90 дней</option>
                  </select>
                </div>
                <button type="submit" className="btn btn-primary" disabled={isIssuing || !doctorId}>
                  {isIssuing ? 'Создаём…' : 'Создать QR'}
                </button>
              </form>
            )}
          </div>

          {issued && (
            <div className="card" style={{ marginTop: 16, display: 'flex', gap: 20, flexWrap: 'wrap', alignItems: 'center' }}>
              <img
                src={issued.qrImage}
                alt={'QR-приглашение для врача ' + ((issued.doctor && issued.doctor.fullName) || '')}
                width={180}
                height={180}
                style={{ borderRadius: 4, background: '#FFFCF7', padding: 8, border: '1px solid var(--border)' }}
              />
              <div style={{ flex: '1 1 260px', minWidth: 0 }}>
                <p className="eyebrow" style={{ marginBottom: 6 }}>ПРИГЛАШЕНИЕ ГОТОВО</p>
                <p style={{ margin: '0 0 6px' }}>
                  {(issued.doctor && issued.doctor.fullName) || 'Врач'} · до {formatDate(issued.expiresAt)}
                </p>
                <p className="muted" style={{ margin: '0 0 10px', fontSize: 13, wordBreak: 'break-all' }}>
                  {issued.inviteUrl}
                </p>
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                  <button type="button" className="btn btn-ghost btn-small" onClick={copyLink}>
                    Скопировать ссылку
                  </button>
                  <button
                    type="button"
                    className="btn btn-ghost btn-small"
                    onClick={() => setIssued(null)}
                  >
                    Скрыть
                  </button>
                </div>
              </div>
            </div>
          )}

          <h3 className="section-title">Выданные приглашения{invites.length ? ' · ' + invites.length : ''}</h3>
          <div className="card" style={{ padding: invites.length === 0 ? 8 : 0 }}>
            {invites.length === 0 ? (
              <p className="muted" style={{ padding: 12, margin: 0 }}>
                Приглашений ещё не было. Создайте первое — оно появится здесь со статусом.
              </p>
            ) : (
              <ul style={{ listStyle: 'none', margin: 0, padding: 0 }}>
                {invites.map((invite) => (
                  <li key={invite.id} className="chat-list-item" style={{ color: 'inherit' }}>
                    <div className="info">
                      <div className="name">
                        {invite.doctor ? invite.doctor.fullName || 'Врач' : 'Врач удалён'}
                      </div>
                      <div className="last">
                        {STATUS_LABEL[invite.status] || invite.status} · до {formatDate(invite.expiresAt)}
                        {invite.usedAt ? ' · использовано ' + formatDate(invite.usedAt) : ''}
                      </div>
                    </div>
                    {(invite.status === 'active' || invite.status === 'used') && (
                      <button
                        type="button"
                        className="btn btn-ghost btn-small"
                        onClick={() => revoke(invite)}
                        aria-label={'Отозвать приглашение врача ' + (invite.doctor ? invite.doctor.fullName : '')}
                      >
                        Отозвать
                      </button>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </div>
        </>
      )}
    </div>
  );
};

export default ClinicInvitesPage;
