/**
 * Settings: profile, convenience time, prices, backups with password, export/import
 */
import React, { useState, useEffect, useCallback } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../services/api';
import { useAuth } from '../context/AuthContext';
import { createKeyBackup, restoreKeyBackup } from '../services/keyBackup';
import { ensureRegisteredKey } from '../services/e2eCrypto';
import { discoverAndPairLoomedDevice, webBluetoothCapabilities } from '../services/webBluetooth';
import ThemeSwitch from '../components/ThemeSwitch';

const SettingsPage = () => {
  const [bleBusy, setBleBusy] = useState(false);
  const [bleStatus, setBleStatus] = useState('');
  const bleCaps = webBluetoothCapabilities();
  const [profile, setProfile] = useState({ firstName: '', lastName: '', middleName: '', specialty: '', qualification: '' });
  const [workingHours, setWorkingHours] = useState('09:00 - 18:00');
  const [convenienceTime, setConvenienceTime] = useState('10:00 - 18:00 (пн-пт)');
  const [freeDays, setFreeDays] = useState(30);
  const [messagePrice, setMessagePrice] = useState(50);
  const [commission, setCommission] = useState(20);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');

  const [backupPassword, setBackupPassword] = useState('');
  const [backupConfirm, setBackupConfirm] = useState('');
  const [restorePassword, setRestorePassword] = useState('');
  const [backups, setBackups] = useState([]);
  const [isWorking, setIsWorking] = useState(false);

  // Перенос ключа шифрования на другое устройство.
  const [keyPhrase, setKeyPhrase] = useState('');
  const [keyBusy, setKeyBusy] = useState(false);
  const [keyNotice, setKeyNotice] = useState('');
  const [keyError, setKeyError] = useState('');
  // §5.3: список устройств аккаунта. Новое устройство не должно появляться
  // незаметно — его видно здесь, а лишнее можно отозвать.
  const [devices, setDevices] = useState([]);
  const [deviceBusyId, setDeviceBusyId] = useState(null);

  // Гостевой аккаунт (вход по QR): возможность создать полноценный аккаунт.
  const { user } = useAuth();
  const isGuest = !!(user && user.email && /@guest\.(?:loomed|medchat)\.local$/.test(user.email));
  const [guestEmail, setGuestEmail] = useState('');
  const [guestPassword, setGuestPassword] = useState('');
  const [guestBusy, setGuestBusy] = useState(false);

  const [regional, setRegional] = useState(null);
  const [topupBusy, setTopupBusy] = useState(false);
  const [topupResult, setTopupResult] = useState(null);
  const [topupError, setTopupError] = useState('');

  const load = useCallback(async () => {
    try {
      const me = await api.get('/api/users/me');
      const userData = me.data || me;
      if (userData.regionalProfile) setRegional(userData.regionalProfile);
      setProfile({
        firstName: userData.firstName || '',
        lastName: userData.lastName || '',
        middleName: userData.middleName || '',
        specialty: (userData.specialty && (userData.specialty.name || userData.specialty)) || '',
        qualification: userData.qualification || '',
      });
      if (userData.workingHours) setWorkingHours(userData.workingHours);
      if (userData.settings) {
        if (userData.settings.convenienceTime) setConvenienceTime(userData.settings.convenienceTime);
        if (userData.settings.freeMessagesPeriod) setFreeDays(userData.settings.freeMessagesPeriod);
        if (userData.settings.messagePrice) setMessagePrice(userData.settings.messagePrice);
        if (userData.settings.commissionRate != null) setCommission(userData.settings.commissionRate);
      }
    } catch (err) {
      setError(err.message);
    }
    try {
      const list = await api.get('/api/backups');
      setBackups(list.data || []);
    } catch (err) {
      // ignore
    }
    try {
      const keys = await api.get('/api/keys');
      setDevices(keys.data || []);
    } catch (err) {
      // Ключи могут быть ещё не зарегистрированы — не мешаем остальным настройкам.
    }
  }, []);

  const handleRevokeDevice = async (keyId) => {
    if (!window.confirm('Отозвать это устройство? Оно перестанет получать новые сообщения.')) return;
    setDeviceBusyId(keyId);
    setError('');
    try {
      await api.delete('/api/keys/' + encodeURIComponent(keyId));
      setNotice('Устройство отозвано');
      const keys = await api.get('/api/keys');
      setDevices(keys.data || []);
    } catch (err) {
      setError(err.message);
    } finally {
      setDeviceBusyId(null);
    }
  };

  useEffect(() => { load(); }, [load]);

  const flash = (msg) => { setNotice(msg); setError(''); setTimeout(() => setNotice(''), 3000); };

  const handleSaveProfile = async (e) => {
    e.preventDefault();
    try {
      await api.put('/api/users/me', profile);
      flash('Профиль сохранен');
    } catch (err) {
      setError(err.message);
    }
  };

  const handleSaveChatSettings = async (e) => {
    e.preventDefault();
    try {
      await api.put('/api/chats/settings', {
        workingHours,
        convenienceTime,
        freeMessagesPeriod: Number(freeDays),
        messagePrice: Number(messagePrice),
        commissionRate: Number(commission),
      });
      flash('Настройки чатов сохранены');
    } catch (err) {
      try {
        await api.put('/api/users/me', {
          workingHours,
          convenienceTime,
          freeMessagesPeriod: Number(freeDays),
          messagePrice: Number(messagePrice),
          commissionRate: Number(commission),
        });
        flash('Настройки сохранены');
      } catch (err2) {
        setError(err2.message);
      }
    }
  };

  const handleSavePassword = async (e) => {
    e.preventDefault();
    const form = e.target;
    const currentPassword = form.current.value;
    const newPassword = form.next.value;
    const confirmPassword = form.confirm.value;
    if (newPassword !== confirmPassword) {
      setError('Новые пароли не совпадают');
      return;
    }
    try {
      await api.put('/api/users/me/password', { currentPassword, newPassword, confirmPassword });
      flash('Пароль изменен');
      form.reset();
    } catch (err) {
      setError(err.message);
    }
  };

  const validateBackupPassword = () => {
    if (backupPassword.length < 8) {
      setError('Пароль копии должен быть не короче 8 символов');
      return false;
    }
    if (backupPassword !== backupConfirm) {
      setError('Пароли копии не совпадают');
      return false;
    }
    return true;
  };

  const handleCreateBackup = async () => {
    if (!validateBackupPassword()) return;
    setIsWorking(true);
    try {
      await api.post('/api/backups', { password: backupPassword, dataTypes: ['all'], type: 'manual' });
      flash('Облачная копия создана');
      setBackupConfirm('');
      const list = await api.get('/api/backups');
      setBackups(list.data || []);
    } catch (err) {
      setError(err.message);
    } finally {
      setIsWorking(false);
    }
  };

  const handleExport = async () => {
    if (!validateBackupPassword()) return;
    setIsWorking(true);
    try {
      const data = await api.post('/api/backups/export', { password: backupPassword, dataTypes: ['all'] });
      const url = data.downloadUrl || (data.data && data.data.downloadUrl);
      if (url) {
        // window.open cannot send X-Requested-With, which the cookie-authenticated
        // server requires, so the file is fetched by the API client instead.
        const saved = await api.downloadFile(
          url.replace(/^\/?api\//, '/api/'),
          'loomed-backup.json'
        );
        flash('Файл сохранён: ' + saved.filename);
      } else {
        flash('Экспорт выполнен');
      }
    } catch (err) {
      setError(err.message);
    } finally {
      setIsWorking(false);
    }
  };

  const handleBlePair = async () => {
    setBleBusy(true);
    setBleStatus('');
    try {
      if (!bleCaps.bleDiscovery) {
        setBleStatus(`Bluetooth-сопряжение недоступно в этом браузере (${bleCaps.reason}). Используйте QR-сопряжение на странице устройств.`);
        return;
      }
      const result = await discoverAndPairLoomedDevice({
        confirmSas: async (sas) => window.confirm(`Код подтверждения на другом устройстве: ${sas}. Совпадает?`),
      });
      setBleStatus(`Сопряжение с ${result.deviceName || 'устройством'} подтверждено (SAS сверен).`);
    } catch (e) {
      setBleStatus(e.code === 'BLE_UNSUPPORTED' || /navigator/i.test(String(e.message))
        ? 'Bluetooth-сопряжение недоступно в этом браузере. Используйте QR-сопряжение.'
        : `Сопряжение не удалось: ${e.message || e.code || 'ошибка BLE'}`);
    } finally {
      setBleBusy(false);
    }
  };

  const handleRestore = async (backupId) => {
    if (!restorePassword) {
      setError('Введите пароль от копии в поле ниже');
      return;
    }
    if (!window.confirm('Восстановить данные из копии? Текущие данные будут заменены.')) return;
    setIsWorking(true);
    try {
      const verify = await api.post('/api/backups/verify-password', { backupId, password: restorePassword });
      const valid = verify.data ? verify.data.valid : verify.valid;
      if (!valid) {
        setError('Неверный пароль копии');
        return;
      }
      await api.post('/api/backups/' + backupId + '/restore', { password: restorePassword });
      flash('Данные восстановлены');
    } catch (err) {
      setError(err.message);
    } finally {
      setIsWorking(false);
    }
  };

  const handleDeleteBackup = async (backupId) => {
    if (!window.confirm('Удалить копию?')) return;
    try {
      await api.delete('/api/backups/' + backupId, { password: restorePassword });
      const list = await api.get('/api/backups');
      setBackups(list.data || []);
    } catch (err) {
      setError(err.message);
    }
  };

  const handleImport = async (e) => {
    const file = e.target.files && e.target.files[0];
    if (!file) return;
    if (!restorePassword) {
      setError('Введите пароль от файла копии');
      return;
    }
    setIsWorking(true);
    try {
      const formData = new FormData();
      formData.append('file', file);
      formData.append('password', restorePassword);
      await api.upload('/api/backups/import', formData);
      flash('Данные импортированы');
    } catch (err) {
      setError(err.message);
    } finally {
      setIsWorking(false);
      e.target.value = '';
    }
  };

  // Создание аккаунта из гостевого: история чатов закрепляется за пациентом.
  const handleGuestUpgrade = async (e) => {
    e.preventDefault();
    setGuestBusy(true);
    setError('');
    try {
      const data = await api.post('/api/guest/upgrade', { email: guestEmail, password: guestPassword });
      flash('Аккаунт создан: история чатов закреплена за вами');
      setTimeout(() => { window.location.href = '/settings'; }, 800);
    } catch (err) {
      setError(err.message);
    } finally {
      setGuestBusy(false);
    }
  };

  // Перенос ключа шифрования: копия шифруется парольной фразой на клиенте,
  // сервер получает только шифротекст.
  const handleCreateKeyBackup = async () => {
    setKeyError('');
    setKeyNotice('');
    if (!user || !user.id) {
      setKeyError('Нужно войти в аккаунт');
      return;
    }
    if (keyPhrase.length < 8) {
      setKeyError('Парольная фраза — минимум 8 символов');
      return;
    }
    setKeyBusy(true);
    try {
      await createKeyBackup(user.id, keyPhrase);
      setKeyNotice('Ключ зашифрован и сохранён: его можно восстановить на другом устройстве этой же фразой');
    } catch (err) {
      setKeyError(err.message);
    } finally {
      setKeyBusy(false);
    }
  };

  const handleRestoreKeyBackup = async () => {
    setKeyError('');
    setKeyNotice('');
    if (!user || !user.id) {
      setKeyError('Нужно войти в аккаунт');
      return;
    }
    if (!keyPhrase) {
      setKeyError('Введите парольную фразу от копии ключа');
      return;
    }
    setKeyBusy(true);
    try {
      await restoreKeyBackup(user.id, keyPhrase);
      setKeyNotice('Ключ восстановлен на этом устройстве: старая переписка снова читается');
    } catch (err) {
      setKeyError(err.message);
    } finally {
      setKeyBusy(false);
    }
  };

  const handleTestTopUp = async () => {
    setTopupBusy(true);
    setTopupError('');
    setTopupResult(null);
    try {
      const res = await api.post('/api/payments/test-topup');
      const data = (res && res.data) || {};
      setTopupResult({

        payment: data.payment || null,
        balance: data.balance || null,
      });
    } catch (err) {
      setTopupError(err.message || 'Не удалось провести тестовый платёж');
    } finally {
      setTopupBusy(false);
    }
  };

  // §3.9 self-service: DELETE /api/users/me стирает серверные данные аккаунта.
  // Пароль уходит как подтверждение; после 200 локальную сессию сбрасываем.
  const [deletePassword, setDeletePassword] = useState('');
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteError, setDeleteError] = useState('');

  const handleDeleteAccount = async () => {
    setDeleteError('');
    if (!deletePassword) {
      setDeleteError('Введите пароль для подтверждения');
      return;
    }
    if (!window.confirm('Удалить аккаунт безвозвратно? Серверные данные, чаты и ключи будут стёрты.')) {
      return;
    }
    setDeleteBusy(true);
    try {
      await api.delete('/api/users/me', { password: deletePassword });
      window.alert('Аккаунт удалён');
      window.location.href = '/login';
    } catch (err) {
      setDeleteError(err.message || 'Не удалось удалить аккаунт');
      setDeleteBusy(false);
    }
  };

  const [pqOn, setPqOn] = useState(() => {
    try {
      return localStorage.getItem('loomed.pq') !== '0';
    } catch (e) {
      return true;
    }
  });
  const [pqBusy, setPqBusy] = useState(false);
  const [pqStatus, setPqStatus] = useState('');
  const handleTogglePq = async () => {
    const next = !pqOn;
    setPqBusy(true);
    setPqStatus('');
    try {
      try {
        localStorage.setItem('loomed.pq', next ? '1' : '0');
      } catch (e) {}
      if (user && user.id) await ensureRegisteredKey(user.id, { withPq: next });
      setPqOn(next);
      setPqStatus(
        next
          ? 'Постквантовая защита включена: ключ ML-KEM-768 опубликован.'
          : 'Постквантовая защита выключена: устройство работает в классическом режиме v3.'
      );
    } catch (err) {
      setPqStatus('Не удалось переключить: ' + (err.message || 'ошибка'));
    } finally {
      setPqBusy(false);
    }
  };

  return (
    <div className="settings-page">
      <div className="page-head">
        <div>
          <p className="eyebrow">УЧЁТНАЯ ЗАПИСЬ</p>
          <h1>Настройки</h1>
        </div>
        <p className="muted">Ключи и копии остаются у вас</p>
      </div>
      {error && <div className="alert alert-error">{error}</div>}
      {notice && <div className="alert alert-success">{notice}</div>}

      {isGuest && (
        <form className="card" onSubmit={handleGuestUpgrade} style={{ marginBottom: 16 }}>
          <h3 style={{ marginTop: 0 }}>Создать аккаунт (сейчас вы анонимный гость)</h3>
          <p className="muted" style={{ fontSize: 14 }}>
            Вы вошли по QR-приглашению без регистрации. Создайте аккаунт, чтобы
            закрепить историю чатов за собой и входить с любого устройства.
          </p>
          <label className="muted" htmlFor="guest-email">Email</label>
          <input id="guest-email" name="guestEmail" className="search-input" type="email" autoComplete="username" required value={guestEmail} onChange={(e) => setGuestEmail(e.target.value)} />
          <label className="muted" htmlFor="guest-password">Пароль (минимум 8 символов)</label>
          <input id="guest-password" name="guestPassword" className="search-input" type="password" autoComplete="new-password" minLength="8" required value={guestPassword} onChange={(e) => setGuestPassword(e.target.value)} />
          <button className="btn btn-primary" type="submit" disabled={guestBusy} style={{ marginTop: 12 }}>
            {guestBusy ? 'Создаём...' : 'Создать аккаунт'}
          </button>
        </form>
      )}

      {!isGuest && (
        <div className="card" style={{ marginBottom: 16 }}>
          <h3 style={{ marginTop: 0 }}>Тестовый баланс</h3>
          <p className="muted" style={{ fontSize: 14, marginTop: 0 }}>
            Кнопка имитирует оплату на сервере: создаётся платёж с чеком и начисляется
            1000 ₽ на баланс. Деньги вымышленные — реальная оплата не проводится.
            При тратах на платные сообщения доход распределяется врачу и клинике.
          </p>
          <button
            type="button"
            className="btn btn-primary"
            onClick={handleTestTopUp}
            disabled={topupBusy}
          >
            {topupBusy ? 'Проводим платёж…' : '+1000 ₽'}
          </button>
          {topupError ? (
            <div className="alert alert-error" role="alert" style={{ marginTop: 12 }}>{topupError}</div>
          ) : null}
          {topupResult ? (
            <div className="alert alert-success" role="status" style={{ marginTop: 12 }}>
              <div>
                Платёж проведён (имитация): +{topupResult.payment ? topupResult.payment.amount : 1000} ₽
                {topupResult.payment && topupResult.payment.receipt
                  ? `, чек №${topupResult.payment.receipt.number}`
                  : ''}
              </div>
              {topupResult.balance ? (
                <div>
                  Баланс: {Number(topupResult.balance.available).toLocaleString('ru-RU')} ₽
                </div>
              ) : null}
            </div>
          ) : null}
        </div>
      )}

      <div className="card" style={{ marginBottom: 16 }}>
        <h3 style={{ marginTop: 0 }}>Диагностика и Trace</h3>
        <p className="muted" style={{ fontSize: 14, marginTop: 0 }}>
          Журнал событий этого устройства: вход, обмен с сервером, статусы сообщений и файлов.
          Одна операция прослеживается по trace_id, отчёт выгружается только по вашему
          подтверждению и без открытого текста.
        </p>
        <Link className="btn" to="/diagnostics">Открыть диагностику</Link>
      </div>

      <div className="card" style={{ marginBottom: 16 }}>
        <h3>Оформление</h3>
        <p className="muted" style={{ fontSize: 14, marginTop: 0 }}>
          Светлая или тёмная тема, либо как в системе. Выбор сохраняется на этом устройстве.
        </p>
        <ThemeSwitch />
      </div>

      <div className="card" style={{ marginBottom: 16 }}>
        <h3>Регион и правовой профиль</h3>
        {regional ? (
          <dl className="settings-kv">
            <dt>Регион аккаунта</dt>
            <dd>{regional.profileName}</dd>
            <dt>Размещение данных</dt>
            <dd>
              База: {regional.infrastructure.dataResidency.database}, файлы: {regional.infrastructure.dataResidency.files},
              {' '}журналы: {regional.infrastructure.dataResidency.logs}
            </dd>
            <dt>Хранение сообщений</dt>
            <dd>{regional.notifications.retentionNotice}</dd>
            <dt>Пользовательские документы</dt>
            <dd>{regional.documents.terms}</dd>
          </dl>
        ) : (
          <p className="muted" style={{ fontSize: 14, marginTop: 0 }}>Загрузка профиля…</p>
        )}
        <p className="muted" style={{ fontSize: 13, marginBottom: 0 }}>
          Юрисдикция закрепляется за аккаунтом при регистрации и подтверждается сервером.
          Обычная смена страны в настройках её не меняет: для другой юрисдикции создайте отдельный аккаунт.
        </p>
      </div>

      <div className="card" style={{ marginBottom: 16 }}>
        <h3>Устройства аккаунта</h3>
        <p className="muted" style={{ fontSize: 14, marginTop: 0 }}>
          Каждое устройство хранит свой ключ расшифровки; сервер знает только открытые ключи.
          Новое устройство появляется в этом списке — если его добавили не вы, отзовите его.
        </p>
        <p style={{ margin: '12px 0' }}>
          <a className="btn" href="/settings/pairing">Сопряжение нового устройства по QR</a>
        </p>
        {devices.length === 0 ? (
          <p className="muted">Ключи устройств ещё не зарегистрированы.</p>
        ) : (
          <ul style={{ listStyle: 'none', padding: 0, margin: 0 }}>
            {devices.map((device) => (
              <li
                key={device.keyId}
                style={{ display: 'flex', justifyContent: 'space-between', gap: 12, alignItems: 'center', padding: '8px 0', borderBottom: '1px solid var(--border)' }}
              >
                <div>
                  <div>{device.deviceName || device.keyId}</div>
                  <div className="muted" style={{ fontSize: 12 }}>
                    ключ {String(device.fingerprint || '').slice(0, 16)} ·{" "}
                    {device.isActive === false ? 'отозвано' : 'активно'}
                  </div>
                </div>
                <button
                  type="button"
                  className="btn btn-secondary btn-small"
                  onClick={() => handleRevokeDevice(device.keyId)}
                  disabled={deviceBusyId === device.keyId || device.isActive === false}
                >
                  {deviceBusyId === device.keyId ? 'Отзываем...' : 'Отозвать'}
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>

      <div className="grid">
        <form className="card" onSubmit={handleSaveProfile}>
          <h3>Профиль</h3>
          <label className="muted" htmlFor="profile-lastName">Фамилия</label>
          <input id="profile-lastName" name="lastName" autoComplete="family-name" className="search-input" value={profile.lastName} onChange={(e) => setProfile({ ...profile, lastName: e.target.value })} />
          <label className="muted" htmlFor="profile-firstName">Имя</label>
          <input id="profile-firstName" name="firstName" autoComplete="given-name" className="search-input" value={profile.firstName} onChange={(e) => setProfile({ ...profile, firstName: e.target.value })} />
          <label className="muted" htmlFor="profile-middleName">Отчество</label>
          <input id="profile-middleName" name="middleName" autoComplete="additional-name" className="search-input" value={profile.middleName} onChange={(e) => setProfile({ ...profile, middleName: e.target.value })} />
          <label className="muted" htmlFor="profile-qualification">Квалификация</label>
          <input id="profile-qualification" name="qualification" className="search-input" value={profile.qualification} onChange={(e) => setProfile({ ...profile, qualification: e.target.value })} />
          <button className="btn btn-primary" type="submit" style={{ marginTop: 12 }}>Сохранить профиль</button>
        </form>

        <form className="card" onSubmit={handleSaveChatSettings}>
          <h3>Чаты и тарифы</h3>
          <label className="muted" htmlFor="chat-workingHours">Часы работы</label>
          <input id="chat-workingHours" name="workingHours" className="search-input" value={workingHours} onChange={(e) => setWorkingHours(e.target.value)} />
          <label className="muted" htmlFor="chat-convenienceTime">Удобное время для ответов (видят пациенты)</label>
          <input id="chat-convenienceTime" name="convenienceTime" className="search-input" value={convenienceTime} onChange={(e) => setConvenienceTime(e.target.value)} />
          <label className="muted" htmlFor="chat-freeDays">Бесплатные сообщения, дней после приема</label>
          <input id="chat-freeDays" name="freeDays" className="search-input" type="number" min="0" value={freeDays} onChange={(e) => setFreeDays(e.target.value)} />
          <label className="muted" htmlFor="chat-messagePrice">Цена сообщения, ₽</label>
          <input id="chat-messagePrice" name="messagePrice" className="search-input" type="number" min="0" value={messagePrice} onChange={(e) => setMessagePrice(e.target.value)} />
          <label className="muted" htmlFor="chat-commission">Комиссия клиники, %</label>
          <input id="chat-commission" name="commission" className="search-input" type="number" min="0" max="100" value={commission} onChange={(e) => setCommission(e.target.value)} />
          <button className="btn btn-primary" type="submit" style={{ marginTop: 12 }}>Сохранить</button>
        </form>

        <form className="card" onSubmit={handleSavePassword}>
          <h3>Безопасность</h3>
          <label className="muted" htmlFor="pwd-current">Текущий пароль</label>
          <input id="pwd-current" className="search-input" name="current" type="password" autoComplete="current-password" required />
          <label className="muted" htmlFor="pwd-next">Новый пароль</label>
          <input id="pwd-next" className="search-input" name="next" type="password" autoComplete="new-password" minLength="8" required />
          <label className="muted" htmlFor="pwd-confirm">Подтвердите новый пароль</label>
          <input id="pwd-confirm" className="search-input" name="confirm" type="password" autoComplete="new-password" minLength="8" required />
          <button className="btn btn-primary" type="submit" style={{ marginTop: 12 }}>Сменить пароль</button>
        </form>
      </div>

      <div className="card">
        <h3>Резервные копии (облачные, с шифрованием паролем)</h3>
        <p className="muted">
          Копия шифруется вашим паролем (XChaCha20-Poly1305). Без пароля
          восстановление невозможно; пароль не хранится на сервере в открытом виде.
        </p>
        <label className="muted" htmlFor="backup-new-passphrase">Пароль для новой копии</label>
        <input className="search-input" id="backup-new-passphrase" type="password" value={backupPassword} onChange={(e) => setBackupPassword(e.target.value)} placeholder="Минимум 8 символов" />
        <label className="muted" htmlFor="backup-confirm-passphrase">Подтвердите пароль</label>
        <input className="search-input" id="backup-confirm-passphrase" type="password" value={backupConfirm} onChange={(e) => setBackupConfirm(e.target.value)} />
        <div className="row" style={{ marginTop: 12 }}>
          <button className="btn btn-primary" onClick={handleCreateBackup} disabled={isWorking}>Создать облачную копию</button>
          <button className="btn btn-secondary" onClick={handleExport} disabled={isWorking}>Экспорт локально</button>
          <label className="btn btn-secondary" style={{ cursor: 'pointer' }}>
            Импорт из файла
            <input type="file" style={{ display: 'none' }} onChange={handleImport} />
          </label>
        </div>

        <label className="muted" htmlFor="restore-backup-passphrase">Пароль существующей копии</label>
        <input className="search-input" type="password" id="restore-backup-passphrase" value={restorePassword} onChange={(e) => setRestorePassword(e.target.value)} placeholder="Пароль от копии" />

        <h3 className="section-title">Мои копии</h3>
        <div className="table-wrap">
        <table className="table">
          <thead>
            <tr><th scope="col">Дата</th><th scope="col">Тип</th><th scope="col">Статус</th><th scope="col">Действия</th></tr>
          </thead>
          <tbody>
            {backups.map((b) => (
              <tr key={b.id}>
                <td>{b.createdAt ? new Date(b.createdAt).toLocaleString('ru-RU') : ''}</td>
                <td>{b.type === 'auto' ? 'Авто' : 'Ручная'}</td>
                <td>{b.status || 'completed'}</td>
                <td>
                  <button className="btn btn-secondary btn-small" onClick={() => handleRestore(b.id)}>Восстановить</button>{' '}
                  <button className="btn btn-secondary btn-small" style={{ color: 'var(--error)' }} onClick={() => handleDeleteBackup(b.id)}>Удалить</button>
                </td>
              </tr>
            ))}
            {backups.length === 0 && <tr><td colSpan="4" className="muted">Копий нет</td></tr>}
          </tbody>
        </table>
        </div>
      </div>

      <div className="card">
        <h3>Ключ шифрования на новом устройстве</h3>
        <p className="muted">
          Переписка зашифрована ключом этого устройства. Чтобы читать старые чаты
          после переустановки или на втором устройстве, зашифруйте ключ парольной
          фразой и сохраните копию на сервере. Сервер видит только шифротекст:
          без фразы копия бесполезна, восстановить забытую фразу нельзя.
        </p>
        {keyError && <div className="alert alert-error">{keyError}</div>}
        {keyNotice && <div className="alert alert-success">{keyNotice}</div>}
        <label className="muted" htmlFor="key-backup-phrase">Парольная фраза (минимум 8 символов)</label>
        <input
          className="search-input"
          type="password"
          id="key-backup-phrase"
          value={keyPhrase}
          onChange={(e) => setKeyPhrase(e.target.value)}
          placeholder="Одна и та же фраза для копии и восстановления"
        />
        <div className="row" style={{ marginTop: 12 }}>
          <button className="btn btn-primary" onClick={handleCreateKeyBackup} disabled={keyBusy}>
            Сохранить копию ключа
          </button>
          <button className="btn btn-secondary" onClick={handleRestoreKeyBackup} disabled={keyBusy}>
            Восстановить ключ здесь
          </button>
        </div>
      </div>

      <div className="card">
        <h3>Прямое сопряжение по Bluetooth</h3>
        <p className="muted">
          Обмен публичными ключами через BLE: по радио передаётся только
          рукопожатие и код подтверждения (SAS), сообщения и файлы идут через
          основной шифрованный канал. Веб-версия поддерживает BLE там, где
          браузер даёт доступ к Web Bluetooth.
        </p>
        {bleStatus && <p className="muted" role="status">{bleStatus}</p>}
        <div className="row" style={{ marginTop: 12 }}>
          <button className="btn btn-secondary" onClick={handleBlePair} disabled={bleBusy}>
            {bleBusy ? 'Поиск устройства…' : 'Найти и сопрячь устройство'}
          </button>
        </div>
      </div>

      <div className="card">
        <h3>Постквантовая защита (ML-KEM-768)</h3>
        <p className="muted">
          Гибридный конверт v3: к X25519 добавляется постквантовый обмен
          ML-KEM-768, сообщения подписываются Ed25519. Включено по умолчанию;
          выключение переводит устройство на классический v3 без PQ-ключа.
        </p>
        {pqStatus && <p className="muted" role="status">{pqStatus}</p>}
        <div className="row" style={{ marginTop: 12 }}>
          <button
            className={'btn ' + (pqOn ? 'btn-secondary' : 'btn-primary')}
            onClick={handleTogglePq}
            disabled={pqBusy}
            aria-pressed={pqOn}
          >
            {pqBusy ? 'Применяем…' : pqOn ? 'Постквантовая защита: вкл (выключить)' : 'Включить постквантовую защиту'}
          </button>
        </div>
      </div>

      <div className="card">
        <h3>Удаление аккаунта</h3>
        <p className="muted">
          Аккаунт удаляется безвозвратно: серверные данные, чаты и зарегистрированные
          ключи стираются. Перед удалением сохраните копию ключа, иначе старую
          переписку не прочитать.
        </p>
        {deleteError && <div className="alert alert-error" role="alert">{deleteError}</div>}
        <label className="muted" htmlFor="delete-account-password">Пароль для подтверждения</label>
        <input
          className="search-input"
          type="password"
          id="delete-account-password"
          autoComplete="current-password"
          value={deletePassword}
          onChange={(e) => setDeletePassword(e.target.value)}
          placeholder="Ваш пароль"
        />
        <div className="row" style={{ marginTop: 12 }}>
          <button
            className="btn btn-secondary"
            style={{ color: 'var(--error)' }}
            onClick={handleDeleteAccount}
            disabled={deleteBusy}
          >
            {deleteBusy ? 'Удаляем…' : 'Удалить аккаунт'}
          </button>
        </div>
      </div>
    </div>
  );
};

export default SettingsPage;
