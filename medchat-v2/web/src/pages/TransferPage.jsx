import React, { useEffect, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';
import { parseTransferQr, receiveWebTransfer } from '../services/transferReceive.mjs';

export default function TransferPage() {
  const { refreshSession } = useAuth();
  const navigate = useNavigate();
  const [qrValue, setQrValue] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [report, setReport] = useState(null);
  const [scanning, setScanning] = useState(false);
  const videoRef = useRef(null);
  const streamRef = useRef(null);

  const stopScan = () => {
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((track) => track.stop());
      streamRef.current = null;
    }
    setScanning(false);
  };

  useEffect(() => stopScan, []);

  const startScan = async () => {
    setError('');
    if (typeof window === 'undefined' || !('BarcodeDetector' in window) || !navigator.mediaDevices) {
      setError('Сканирование камерой недоступно в этом браузере. Вставьте содержимое QR-кода в поле ниже.');
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } });
      streamRef.current = stream;
      setScanning(true);
      if (videoRef.current) {
        videoRef.current.srcObject = stream;
        await videoRef.current.play();
      }
      const detector = new window.BarcodeDetector({ formats: ['qr_code'] });
      const tick = async () => {
        if (!streamRef.current) return;
        try {
          const codes = await detector.detect(videoRef.current);
          const found = (codes || []).map((c) => c.rawValue).find((v) => parseTransferQr(v));
          if (found) {
            setQrValue(found);
            stopScan();
            return;
          }
        } catch (e) {
          // Пустой кадр или камера ещё фокусируется: пробуем следующий кадр.
        }
        if (streamRef.current) setTimeout(tick, 300);
      };
      tick();
    } catch (e) {
      stopScan();
      setError('Не удалось открыть камеру. Вставьте содержимое QR-кода в поле ниже.');
    }
  };

  const handleSubmit = async (event) => {
    event.preventDefault();
    setError('');
    setReport(null);
    if (!parseTransferQr(qrValue)) {
      setError('Это не QR-код переноса Loomed. Строка должна начинаться с medchat-transfer://t/');
      return;
    }
    setBusy(true);
    try {
      const result = await receiveWebTransfer({ qrValue, applySession: refreshSession });
      setReport(result.report);
    } catch (err) {
      setError(err && err.message ? err.message : 'Не удалось принять перенос');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="auth-page">
      <form className="auth-card" onSubmit={handleSubmit}>
        <h2 className="auth-title">Перенос с телефона</h2>
        <p className="auth-lead">
          Создайте перенос на старом устройстве и отсканируйте QR-код или вставьте его содержимое.
          Ключ шифрования передаётся только внутри QR-кода.
        </p>

        {error && (
          <div className="alert alert-error" role="alert">
            {error}
          </div>
        )}

        {report ? (
          <>
            <div className="alert alert-warning" role="status">
              Данные перенесены: ключей — {report.keys}, настроек — {report.settings}.
              История и файлы откроются из аккаунта.
            </div>
            <button type="button" className="btn btn-primary btn-block" onClick={() => navigate('/')}>
              Открыть Loomed
            </button>
          </>
        ) : (
          <>
            <label htmlFor="transferQr">Содержимое QR-кода</label>
            <textarea
              id="transferQr"
              name="transferQr"
              rows={3}
              value={qrValue}
              onChange={(e) => setQrValue(e.target.value)}
              placeholder="medchat-transfer://t/…"
              required
            />
            {scanning ? (
              <div className="transfer-scan">
                <video ref={videoRef} playsInline muted style={{ width: '100%', borderRadius: 12 }} />
                <button type="button" className="btn btn-secondary btn-block" onClick={stopScan}>
                  Остановить камеру
                </button>
              </div>
            ) : (
              <button type="button" className="btn btn-secondary btn-block" onClick={startScan}>
                Сканировать камерой
              </button>
            )}
            <button className="btn btn-primary btn-block" type="submit" disabled={busy}>
              {busy ? 'Переносим…' : 'Перенести данные'}
            </button>
          </>
        )}

        <p className="auth-switch">
          <Link to="/login">Вернуться ко входу</Link>
        </p>
      </form>
    </div>
  );
}
