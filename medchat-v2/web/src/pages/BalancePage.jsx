/**
 * Баланс и платежи (web-клиент, паритет с мобильным BalanceScreen).
 *
 * Контракт сервера:
 *   врач:    GET /api/payments/doctor/balance        { success, data: { available, reserved, total?, currency } }
 *            GET /api/payments/doctor/transactions   { success, data: Transaction[] }
 *   пациент: GET /api/transactions/balance           { success, data: { available, reserved, total, currency } }
 *            GET /api/transactions?limit=50          { success, data: Transaction[] }
 *
 * Страница только для чтения: пополнение и вывод — серверные операции,
 * доступные через тестовый баланс и выплаты (mobile), здесь они не дублируются.
 */
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { api } from '../services/api';
import ThreadMark from '../components/ThreadMark';

const TYPE_LABEL = {
  deposit: 'Пополнение',
  withdrawal: 'Вывод',
  payment: 'Оплата',
  refund: 'Возврат',
  payout: 'Выплата',
  transfer: 'Перевод',
  commission: 'Комиссия',
  bonus: 'Бонус',
  correction: 'Корректировка',
};

const CATEGORY_LABEL = {
  test_topup: 'Пополнение (имитация оплаты)',
  doctor_earning: 'Доход врача за сообщение',
  clinic_earning: 'Доход клиники за сообщение',
};

const STATUS_LABEL = {
  pending: 'В обработке',
  completed: 'Проведена',
  failed: 'Неуспешна',
  cancelled: 'Отменена',
  refunded: 'Возвращена',
};

const money = (value, currency) => {
  if (value === null || value === undefined) return '—';
  const amount = Number(value);
  if (!Number.isFinite(amount)) return '—';
  return amount.toLocaleString('ru-RU', { style: 'currency', currency: currency || 'RUB', maximumFractionDigits: 2 });
};


const formatDate = (value) => {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleDateString('ru-RU', { day: '2-digit', month: '2-digit', year: 'numeric' }) +
    ', ' + date.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
};

const BalancePage = ({ role }) => {
  const [balance, setBalance] = useState(null);
  const [items, setItems] = useState([]);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState('');
  const isDoctor = role === 'doctor';

  const load = useCallback(async () => {
    setIsLoading(true);
    setError('');
    try {
      const [balanceRes, txRes] = isDoctor
        ? await Promise.all([
            api.get('/api/payments/doctor/balance'),
            api.get('/api/payments/doctor/transactions?limit=50'),
          ])
        : await Promise.all([
            api.get('/api/transactions/balance'),
            api.get('/api/transactions?limit=50'),
          ]);
      setBalance((balanceRes && balanceRes.data) || null);
      setItems((txRes && (txRes.data || txRes.transactions)) || []);
    } catch (err) {
      setError(err.message || 'Не удалось загрузить баланс');
    } finally {
      setIsLoading(false);
    }
  }, [isDoctor]);

  useEffect(() => { load(); }, [load]);

  const currency = balance && balance.currency;
  const total = balance ? (balance.total != null ? balance.total : balance.amount) : null;

  const rows = useMemo(() => [...items].sort(
    (a, b) => new Date(b.createdAt) - new Date(a.createdAt),
  ), [items]);

  return (
    <div>
      <div className="page-head">
        <div>
          <p className="eyebrow">{isDoctor ? 'РАСЧЁТЫ' : 'ЛИЧНЫЙ СЧЁТ'}</p>
          <h2>Баланс и платежи</h2>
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

      {isLoading ? (
        <div className="card"><ThreadMark /> <span>Загрузка баланса…</span></div>
      ) : (
        <>
          <div className="dash-stats">
            <div className="dash-stat">
              <span className="dash-stat-label">Доступно</span>
              <span className="dash-stat-value">{money(balance && (balance.available != null ? balance.available : total), currency) || '—'}</span>
            </div>
            <div className="dash-stat">
              <span className="dash-stat-label">В резерве</span>
              <span className="dash-stat-value">{money(balance && balance.reserved, currency)}</span>
            </div>
            <div className="dash-stat">
              <span className="dash-stat-label">Всего</span>
              <span className="dash-stat-value">{money(total, currency)}</span>
            </div>
          </div>

          <h3 className="section-title">Последние операции</h3>
          {rows.length ? (
            rows.map((t) => (
              <div className="card" key={t.id}>

                <div className="card-row">
                  <span>{(t.metadata && CATEGORY_LABEL[t.metadata.category]) || TYPE_LABEL[t.type] || t.type || 'Операция'}</span>
                  <span>{money(t.amount, t.currency)}</span>
                </div>
                <div className="card-row">
                  <span>{formatDate(t.createdAt)}</span>
                  <span>{STATUS_LABEL[t.status] || t.status || '—'}</span>
                </div>
                {t.description ? (
                  <div className="card-row"><span>Описание</span><span>{t.description}</span></div>
                ) : null}
              </div>
            ))
          ) : (
            <div className="card"><p>Операций пока нет.</p></div>
          )}
        </>
      )}
    </div>
  );
};

export default BalancePage;
