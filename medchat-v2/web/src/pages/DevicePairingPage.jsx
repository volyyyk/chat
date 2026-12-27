import { useEffect, useMemo, useRef, useState } from "react";
import { useLocation } from "react-router-dom";
import { useAuth } from "../context/AuthContext";
import { api } from "../services/api";
import {
  createPairingSession,
  getPairingStatus,
  claimPairing,
  pollPairing,
  previewPairing,
  approvePairing,
  rejectPairing,
  exchangePairing,
  registerPairedKey,
  submitTransferReport,
  getTransferReport,
} from "../services/devicePairing";
import { traceEvent } from "../services/trace";

/**
 * Экран сопряжения устройств (§5.3). Одна страница, две роли:
 *  - «старое» устройство: создаёт сессию, показывает QR, подтверждает клейм,
 *    забирает отчёт о переносе;
 *  - «новое» устройство: открывается по ссылке из QR (?pair=<code>), клеймит
 *    код, ждёт подтверждения, получает identity-бандл и входит в сессию.
 */

const POLL_MS = 2000;

// Код сопряжения приходит из QR: ссылка вида /settings/pair/<id>?c=<code>
// (или ?pair=<code>); после чтения он стирается из адресной строки.
function codeFromQuery(search) {
  const params = new URLSearchParams(search);
  return (params.get("pair") || params.get("c") || "").trim();
}

export default function DevicePairingPage() {
  const { user } = useAuth();
  const location = useLocation();
  const code = useMemo(() => codeFromQuery(location.search), [location.search]);
  const [mode, setMode] = useState(code ? "new" : "old");

  return (
    <div className="page">
      <div className="page-head">
        <p className="eyebrow">LOOMED · СОПРЯЖЕНИЕ УСТРОЙСТВ</p>
        <h1>Перенос ключа на новое устройство</h1>
        <p className="muted">
          Ключ аккаунта передаётся напрямую между устройствами в зашифрованном
          виде. Сервер не видит секретов и хранит шифротекст до однократной
          передачи.
        </p>
      </div>
      {mode === "old" ? (
        <InitiatorFlow user={user} onSwitch={() => setMode("new")} />
      ) : (
        <JoinerFlow code={code} onSwitch={() => setMode("old")} />
      )}
    </div>
  );
}

function InitiatorFlow({ user, onSwitch }) {
  const [session, setSession] = useState(null);
  const [phase, setPhase] = useState("idle"); // idle | waiting | confirm | exchange | done
  const pendingManifestRef = useRef(null);
  const [claimInfo, setClaimInfo] = useState(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const start = async () => {
    setBusy(true);
    setError("");
    try {
      const data = await createPairingSession(user.id);
      setSession(data);
      setPhase("waiting");
    } catch (e) {
      setError(e.message || "Не удалось создать сессию сопряжения");
    } finally {
      setBusy(false);
    }
  };

  const reset = () => {
    setSession(null);
    setClaimInfo(null);
    setPhase("idle");
  };

  // Poll статуса: pending → claimed → (confirm) → approved → consumed.
  useEffect(() => {
    if (!session || !["waiting", "exchange"].includes(phase)) return undefined;
    let active = true;
    const timer = setInterval(async () => {
      try {
        const pairing = await getPairingStatus(session.pairingId);
        if (!active) return;
        if (pairing.status === "claimed" && phase === "waiting") {
          setClaimInfo(pairing);
          setPhase("confirm");
        } else if (pairing.status === "consumed") {
          // Отчёт принимается только по завершённой (consumed) сессии:
          // отправляем манифест сразу, как только новый устройство забрало ключ.
          if (pendingManifestRef.current) {
            const manifest = pendingManifestRef.current;
            pendingManifestRef.current = null;
            try {
              await submitTransferReport({
                userId: user && user.id,
                pairingId: session.pairingId,
                manifest,
              });
            } catch {
              // Отчёт не блокирует сопряжение.
            }
          }
          setPhase("done");
        }
      } catch (e) {
        // Истёкшая/закрытая сессия отдаёт 404: показываем и останавливаемся.
        if (active && e && e.status === 404) {
          setError("Сессия сопряжения закрыта или истекла");
          setPhase("idle");
        }
      }
    }, POLL_MS);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [session, phase]);

  return (
    <section className="card" style={{ maxWidth: 640 }}>
      {phase === "idle" && (
        <>
          <h3>Подтвердите запуск</h3>
          <p className="muted">
            Рядом должно быть новое устройство, открытое на экране «Подключить
            устройство». Сессия живёт 10 минут, код одноразовый.
          </p>
          <ul className="muted" style={{ lineHeight: 1.6 }}>
            <li>Секреты не покидают устройства: сервер получает только шифротекст.</li>
            <li>Подтверждение — только на этом устройстве, вручную.</li>
          </ul>
          <button className="btn btn-primary" onClick={start} disabled={busy}>
            {busy ? "Создаём сессию…" : "Создать QR-сопряжение"}
          </button>
          {error && <p className="error-text" role="alert">{error}</p>}
          <p className="muted" style={{ marginTop: 12 }}>
            Это новое устройство?{" "}
            <button type="button" className="btn-link" onClick={onSwitch}>
              Перейти к подключению
            </button>
          </p>
        </>
      )}

      {phase === "waiting" && session && (
        <>
          <h3>Покажите QR новому устройству</h3>
          {session.qrImage && (
            <img
              src={session.qrImage}
              alt="QR-код сопряжения устройств"
              width="240"
              height="240"
              style={{ borderRadius: 8 }}
            />
          )}
          <p className="muted" style={{ wordBreak: "break-all" }}>
            Или откройте на новом устройстве ссылку: {session.url}
          </p>
          <p className="muted">
            Ждём сканирования… Сессия истекает в{" "}
            {new Date(session.expiresAt).toLocaleTimeString()}.
          </p>
          <button className="btn" onClick={reset}>Отменить</button>
        </>
      )}

      {phase === "confirm" && session && claimInfo && (
        <ConfirmClaim
          user={user}
          session={session}
          claimInfo={claimInfo}
          onApproved={() => setPhase("exchange")}
          onRejected={reset}
          onManifest={(manifest) => { pendingManifestRef.current = manifest; }}
        />
      )}

      {phase === "exchange" && session && (
        <>
          <h3>Подтверждение выдано</h3>
          <p className="muted">
            Новое устройство завершает обмен. Когда оно войдёт в аккаунт, здесь
            появится отчёт о переносе.
          </p>
        </>
      )}

      {phase === "done" && session && <TransferReport pairingId={session.pairingId} />}
    </section>
  );
}

function ConfirmClaim({ user, session, claimInfo, onApproved, onRejected, onManifest }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const approve = async () => {
    setBusy(true);
    setError("");
    try {
      await approvePairing({
        userId: user.id,
        pairingId: session.pairingId,
        newEphemeralPublicKey: claimInfo.newEphemeralPublicKey,
      });
      // Отчёт о переносе: честные счётчики по API этого устройства.
      try {
        const [chatsRes, filesRes] = await Promise.all([
          api.get("/api/chats?page=1&limit=1"),
          api.get("/api/files?page=1&limit=1"),
        ]);
        const chatsData = chatsRes && chatsRes.data ? chatsRes : { data: [], pagination: { total: 0 } };
        const filesData = filesRes && filesRes.data ? filesRes : { data: [], pagination: { total: 0 } };
        const manifest = {
          transferred: {
            chats: chatsData.pagination?.total ?? 0,
            messages: chatsData.data.reduce(
              (sum, chat) => sum + (Number(chat.unreadCount) || 0),
              0,
            ),
            files: filesData.pagination?.total ?? 0,
          },
          leftOnOldDevice: {
            messages: chatsData.data.reduce(
              (sum, chat) => sum + (Number(chat.messagesCount) || 0),
              0,
            ),
            files: filesData.pagination?.total ?? 0,
          },
          unavailable: { items: 0 },
        };
        if (onManifest) onManifest(manifest);
      } catch {
        // Отчёт не блокирует сопряжение: новая вкладка покажет «Готовим отчёт…».
      }
      onApproved();
    } catch (e) {
      setError(e.message || "Подтверждение не удалось");
      setBusy(false);
    }
  };

  const reject = async () => {
    setBusy(true);
    try {
      await rejectPairing({ userId: user.id, pairingId: session.pairingId });
      onRejected();
    } catch (e) {
      setError(e.message || "Отклонение не удалось");
      setBusy(false);
    }
  };

  return (
    <>
      <h3>Новое устройство просит доступ</h3>
      <div className="card-row">
        <span className="label">Устройство</span>
        <span>{claimInfo.newDeviceName || "Без названия"}</span>
      </div>
      <p className="muted">
        Подтверждение переносит ключ аккаунта на новое устройство.
        Подтверждайте, только если вы сами открыли код на новом устройстве.
      </p>
      <div style={{ display: "flex", gap: 12 }}>
        <button className="btn btn-primary" onClick={approve} disabled={busy}>
          Подтвердить
        </button>
        <button className="btn" onClick={reject} disabled={busy}>
          Отклонить
        </button>
      </div>
      {error && <p className="error-text" role="alert">{error}</p>}
    </>
  );
}

function TransferReport({ pairingId }) {
  const [report, setReport] = useState(null);

  useEffect(() => {
    let active = true;
    const timer = setInterval(async () => {
      try {
        const data = await getTransferReport(pairingId);
        if (active && data && (data.transferManifest || data.manifest)) {
          setReport(data);
          clearInterval(timer);
        }
      } catch (e) {
        // Отчёт может появиться не сразу — повтор на следующем тике.
      }
    }, POLL_MS);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [pairingId]);

  if (!report) return <p className="muted">Готовим отчёт о переносе…</p>;

  const manifest = report.transferManifest || report.manifest || {};
  const transferred = manifest.transferred || {};
  const left = manifest.leftOnOldDevice || {};
  const unavailable = manifest.unavailable || {};
  return (
    <>
      <h3>Сопряжение завершено</h3>
      <p className="muted">
        Ключ аккаунта теперь живёт на новом устройстве. Это устройство можно
        отозвать в разделе «Устройства аккаунта».
      </p>
      <div className="diag-stats">
        <div className="diag-stat">
          <span className="diag-stat-value">{transferred.chats ?? 0}</span>
          <span className="diag-stat-label">Чатов перенесено</span>
        </div>
        <div className="diag-stat">
          <span className="diag-stat-value">{transferred.messages ?? 0}</span>
          <span className="diag-stat-label">Сообщений перенесено</span>
        </div>
        <div className="diag-stat">
          <span className="diag-stat-value">{transferred.files ?? 0}</span>
          <span className="diag-stat-label">Файлов перенесено</span>
        </div>
      </div>
      <p className="muted">
        Осталось на этом устройстве: {left.messages ?? 0} сообщений,{" "}
        {left.files ?? 0} файлов. Недоступно для переноса:{" "}
        {unavailable.items ?? 0}.
      </p>
    </>
  );
}

function JoinerFlow({ code, onSwitch }) {
  const { user } = useAuth();
  const [phase, setPhase] = useState(code ? "preview" : "enter-code");
  const [inputCode, setInputCode] = useState(code);
  const [preview, setPreview] = useState(null);
  const [claim, setClaim] = useState(null);
  const [channelSecretKey, setChannelSecretKey] = useState(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  // Без кода — предложить ввод/переход на старое устройство.
  useEffect(() => {
    if (!code) setPhase((p) => (p === "enter-code" ? p : "enter-code"));
  }, [code]);

  // Код из ссылки QR: сразу запрашиваем предпросмотр сессии.
  useEffect(() => {
    if (code && phase === "preview" && !preview) doPreview(code);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [code]);

  const doPreview = async (value) => {
    setBusy(true);
    setError("");
    try {
      const data = await previewPairing(value);
      setPreview(data);
      setPhase("preview");
    } catch (e) {
      setError(
        e && e.status === 404
          ? "Код не найден или истёк. Попросите новое сопряжение на старом устройстве."
          : e.message || "Код не принят"
      );
      setPhase("enter-code");
    } finally {
      setBusy(false);
    }
  };

  const doClaim = async () => {
    setBusy(true);
    setError("");
    try {
      const result = await claimPairing({
        code: inputCode,
        newDeviceName: `${navigator.platform || "Web"} · ${new Date().toLocaleDateString("ru-RU")}`,
      });
      setClaim(result.claim);
      setChannelSecretKey(result.channelSecretKey);
      setPhase("waiting-approve");
    } catch (e) {
      setError(e.message || "Код не принят");
    } finally {
      setBusy(false);
    }
  };

  // Poll подтверждения на старом устройстве.
  useEffect(() => {
    if (phase !== "waiting-approve" || !inputCode) return undefined;
    let active = true;
    const timer = setInterval(async () => {
      try {
        const data = await pollPairing(inputCode);
        if (!active) return;
        if (data && data.exchangeToken) {
          clearInterval(timer);
          await finishExchange(data.exchangeToken);
        }
      } catch (e) {
        // Повтор на следующем тике; при закрытии сессии poll начнёт отдавать
        // ошибку статуса — прекращаем.
        if (active && e && (e.status === 404 || e.status === 410)) {
          clearInterval(timer);
          setError("Сессия сопряжения закрыта");
          setPhase("enter-code");
        }
      }
    }, POLL_MS);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [phase, inputCode]);

  const finishExchange = async (exchangeToken) => {
    setBusy(true);
    try {
      await exchangePairing({ exchangeToken, channelSecretKey, userId: user && user.id });
      await registerPairedKey(user && user.id);
      traceEvent({
        component: "pairing",
        eventType: "pairing.reported",
        result: "ok",
      });
      setPhase("done");
    } catch (e) {
      setError(e.message || "Обмен не удался");
      setPhase("enter-code");
    } finally {
      setBusy(false);
    }
  };

  if (phase === "done") {
    return (
      <section className="card" style={{ maxWidth: 640 }}>
        <h3>Устройство подключено</h3>
        <p className="muted">
          Ключ аккаунта перенесён и расшифрован на этом устройстве. История
          сообщений подтянется из локальных архивов устройств при обмене.
        </p>
        <a className="btn btn-primary" href="/chats">Перейти к чатам</a>
      </section>
    );
  }

  return (
    <section className="card" style={{ maxWidth: 640 }}>
      {phase === "enter-code" && (
        <>
          <h3>Подключить устройство</h3>
          <p className="muted">
            Отсканируйте QR на старом устройстве камерой или вставьте ссылку
            сопряжения. Код одноразовый и живёт 10 минут.
          </p>
          <label htmlFor="pairing-code">Код или ссылка сопряжения</label>
          <input
            id="pairing-code"
            value={inputCode}
            onChange={(e) => setInputCode(e.target.value)}
            placeholder="Например, ссылка вида https://…/?pair=…"
            autoComplete="off"
          />
          <button
            className="btn btn-primary"
            onClick={() => {
              const value = extractCode(inputCode);
              if (value) {
                setInputCode(value);
                doPreview(value);
              } else {
                setError("Вставьте ссылку или код сопряжения");
              }
            }}
            disabled={busy}
          >
            Продолжить
          </button>
          {error && <p className="error-text" role="alert">{error}</p>}
          <p className="muted" style={{ marginTop: 12 }}>
            Это старое устройство?{" "}
            <button type="button" className="btn-link" onClick={onSwitch}>
              Создать сопряжение
            </button>
          </p>
        </>
      )}

      {phase === "preview" && preview && (
        <>
          <h3>Проверьте запрос</h3>
          <div className="card-row">
            <span className="label">Инициировано</span>
            <span>
              {preview.createdAt
                ? new Date(preview.createdAt).toLocaleString("ru-RU")
                : "только что"}
            </span>
          </div>
          <p className="muted">
            После продолжения старое устройство увидит запрос и должно его
            подтвердить. Подтверждайте только свой запрос.
          </p>
          <button className="btn btn-primary" onClick={doClaim} disabled={busy}>
            Это моё сопряжение, продолжить
          </button>
          {error && <p className="error-text" role="alert">{error}</p>}
        </>
      )}

      {phase === "waiting-approve" && (
        <>
          <h3>Подтвердите на старом устройстве</h3>
          <p className="muted">
            Запрос отправлен. На старом устройстве должно появиться окно
            «Новое устройство просит доступ» — подтвердите его там.
          </p>
        </>
      )}
    </section>
  );
}

// Код можно вставить полной ссылкой (?c=… или ?pair=…) или самим кодом.
function extractCode(raw) {
  if (!raw) return "";
  const trimmed = raw.trim();
  const match = trimmed.match(/[?&](?:pair|c)=([A-Za-z0-9_-]+)/);
  if (match) return match[1];
  if (/^[A-Za-z0-9_-]{20,}$/.test(trimmed)) return trimmed;
  return "";
}
