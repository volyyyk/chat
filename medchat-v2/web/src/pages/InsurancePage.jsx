/**
 * Страховые обращения (claims): пациент подаёт заявление на возмещение
 * приёма, сотрудники клиники переводят его по статусам
 * submitted → in_review → approved/rejected → paid.
 *
 * Контракт сервера:
 *   GET   /api/insurance-claims              { success, data: { items, count } }
 *   POST  /api/insurance-claims              { insurerName, policyNumber, amount, diagnosis? }
 *   PATCH /api/insurance-claims/:id/review   { status, decisionNotes? }
 */
import React, { useCallback, useEffect, useState } from 'react';
import { api } from '../services/api';
import { useAuth } from '../context/AuthContext';

const STATUS_LABEL = {
  submitted: 'Подано',
  in_review: 'На проверке',
  approved: 'Одобрено',
  rejected: 'Отклонено',
  paid: 'Выплачено',
};

const STAFF_ROLES = ['doctor', 'clinic_admin', 'system_admin'];

const NEXT_ACTIONS = {
  submitted: [['in_review', 'Взять на проверку'], ['approved', 'Одобрить'], ['rejected', 'Отклонить']],
  in_review: [['approved', 'Одобрить'], ['rejected', 'Отклонить']],
  approved: [['paid', 'Отметить выплату']],
  rejected: [],
  paid: [],
};

const InsurancePage = () => {
  const { user } = useAuth();
  const isStaff = STAFF_ROLES.includes(user && user.role);
  const [items, setItems] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const [insurerName, setInsurerName] = useState('');
  const [policyNumber, setPolicyNumber] = useState('');
  const [amount, setAmount] = useState('');
  const [diagnosis, setDiagnosis] = useState('');
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const res = await api.get('/api/insurance-claims');
      const data = res && res.data;
      setItems(Array.isArray(data) ? data : (data && data.items) || []);
    } catch (err) {
      setError(err.message || 'Не удалось загрузить обращения');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { load(); }, [load]);

  const submitClaim = async (event) => {
    event.preventDefault();
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await api.post('/api/insurance-claims', {
        insurerName: insurerName.trim(),
        policyNumber: policyNumber.trim(),
        amount: Number(amount),
        diagnosis: diagnosis.trim() || undefined,
      });
      setInsurerName('');
      setPolicyNumber('');
      setAmount('');
      setDiagnosis('');
      setNotice('Обращение подано');
      await load();
    } catch (err) {
      setError(err.message || 'Не удалось подать обращение');
    } finally {
      setBusy(false);
    }
  };

  const review = async (id, status) => {
    setError('');
    setNotice('');
    try {
      await api.patch('/api/insurance-claims/' + encodeURIComponent(id) + '/review', { status });
      setNotice('Статус обновлён');
      await load();
    } catch (err) {
      setError(err.message || 'Не удалось обновить статус');
    }
  };

  return (
    <div>
      <div className="page-head">
        <div>
          <p className="eyebrow">СТРАХОВАНИЕ</p>
          <h1>Страховые обращения</h1>
        </div>
        <button type="button" className="btn btn-secondary" onClick={load} disabled={loading}>
          Обновить
        </button>
      </div>

      {error ? <div className="alert alert-error" role="alert">{error}</div> : null}
      {notice ? <div className="alert alert-success" role="status">{notice}</div> : null}

      {!isStaff ? (
        <div className="card" style={{ marginBottom: 16 }}>
          <h3 style={{ marginTop: 0 }}>Новое обращение</h3>
          <form onSubmit={submitClaim}>
            <label htmlFor="ins-name">Страховая компания</label>
            <input
              id="ins-name"
              value={insurerName}
              onChange={(e) => setInsurerName(e.target.value)}
              placeholder="Например: СОГАЗ-Мед"
              required
            />
            <label htmlFor="ins-policy">Номер полиса</label>
            <input
              id="ins-policy"
              value={policyNumber}
              onChange={(e) => setPolicyNumber(e.target.value)}
              placeholder="1234 5678 9012 3456"
              required
            />
            <label htmlFor="ins-amount">Сумма к возмещению, ₽</label>
            <input
              id="ins-amount"
              type="number"
              min="1"
              step="0.01"
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
              required
            />
            <label htmlFor="ins-diagnosis">Диагноз или описание (необязательно)</label>
            <textarea
              id="ins-diagnosis"
              rows={2}
              value={diagnosis}
              onChange={(e) => setDiagnosis(e.target.value)}
              placeholder="J06.9 ОРВИ, приём терапевта 15.12"
            />
            <div className="row" style={{ marginTop: 12 }}>
              <button type="submit" className="btn btn-primary" disabled={busy}>
                {busy ? 'Отправляем…' : 'Подать обращение'}
              </button>
            </div>
          </form>
        </div>
      ) : null}

      <h3 className="section-title">Обращения</h3>
      {loading ? (
        <div className="card"><span>Загрузка…</span></div>
      ) : items.length === 0 ? (
        <div className="card"><p>Обращений пока нет.</p></div>
      ) : (
        items.map((claim) => (
          <div className="card" key={claim.id} style={{ marginBottom: 12 }}>
            <div className="row">
              <strong>{claim.claimNumber}</strong>
              <span className="muted">{claim.insurerName}</span>
              <span className="muted">полис {claim.policyNumber}</span>
              <span>{Number(claim.amount).toLocaleString('ru-RU')} {claim.currency}</span>
              <span className="muted">{STATUS_LABEL[claim.status] || claim.status}</span>
            </div>
            {claim.diagnosis ? <p className="muted" style={{ margin: '8px 0 0' }}>{claim.diagnosis}</p> : null}
            {claim.decisionNotes ? <p className="muted" style={{ margin: '4px 0 0' }}>{claim.decisionNotes}</p> : null}
            {isStaff && (NEXT_ACTIONS[claim.status] || []).length > 0 ? (
              <div className="row" style={{ marginTop: 10 }}>
                {(NEXT_ACTIONS[claim.status] || []).map(([status, label]) => (
                  <button
                    key={status}
                    type="button"
                    className={status === 'rejected' ? 'btn btn-ghost btn-small' : 'btn btn-primary btn-small'}
                    onClick={() => review(claim.id, status)}
                  >
                    {label}
                  </button>
                ))}
              </div>
            ) : null}
          </div>
        ))
      )}
    </div>
  );
};

export default InsurancePage;
