/**
 * Chat with a patient: real-time via Socket.IO, convenience time note.
 * E2E-конверты x25519-box (этап 7): шифрование и расшифровка на устройстве
 * (tweetnacl, services/e2eCrypto.js), fail-closed при неполном
 * покрытии ключами — plaintext не отправляется, пользователю показывается ошибка.
 * Double Ratchet: в чате один-на-один на x25519-box (тумблер у поля ввода)
 * сообщение уходит как ratchet-wire внутри конверта {t:"r1",k,w} и
 * расшифровывается здесь же (services/ratchetChat.js) — совместимо с
 * desktop/iOS/Android; при сбое ratchet уходит обычным E2E с честной плашкой.
 * Длинные чаты: обратная курсор-пагинация (?limit=50&before=<ISO createdAt>
 * самого старого загруженного; сервер отдаёт хронологию, total в pagination —
 * под выборкой курсора) + окно рендера RENDER_CAP: в DOM не больше окна
 * сообщений. «Показать более старые» сначала сдвигает окно по уже
 * загруженным, затем подгружает страницу с сервера (scroll-anchoring по
 * высоте контейнера — прокрутка не сбивается); «К последним» возвращается
 * вниз. Автоскролл на новое сообщение — только если пользователь был у
 * нижнего края.
 */
import React, { useState, useEffect, useMemo, useRef, useCallback } from "react";
import { useParams, useNavigate, Link } from "react-router-dom";
import { io } from "socket.io-client";
import { WS_URL } from "../config";
import { api, getToken } from "../services/api";
import { aiClient, buildSummaryPayload } from "../services/aiClient";
import { archiveMessages, archivedMessages, mergeArchived, deleteFromArchive } from "../services/localArchive";
import { saveThenAck, deviceKeyForEnvelope } from "../services/relayAck";
import { syncPendingDeletions, requestDeleteEverywhere } from "../services/deletionCommands";
import { highlightTriggers, TRIGGER_CATEGORIES } from "../services/triggerHighlight";
import { fetchMessageStatuses, statusLabel } from "../services/messageStatus";
import { createTraceId, traceEvent } from "../services/trace";
import { createCallSession, detectE2eeSupport } from "../services/callSession";
import { createGroupCallSession } from "../services/groupCallSession";
import { createGroupCallMedia, isGroupMediaSupported } from "../services/groupCallMedia";
import { createGroupCallMesh } from "../services/groupCallMesh";
import ThreadMark from "../components/ThreadMark";

const traceDeletionResults = (results) => {
  for (const result of results || []) {
    const traceId = createTraceId("del");
    traceEvent({
      traceId,
      component: "deletion",
      eventType: "deletion.applied",
      result: result.applied ? "ok" : "error",
      errorCode: result.applied ? undefined : "DELETE_FAILED",
    });
    traceEvent({
      traceId,
      component: "deletion",
      eventType: "deletion.ack",
      result: result.acked ? "ok" : "error",
      errorCode: result.acked ? undefined : "ACK_FAILED",
    });
  }
};
import { useAuth } from "../context/AuthContext";

const cleanName = (value) =>
  String(value || "")
    .replace(/\uFFFD/g, "")
    .replace(/[\u0000-\u001F\u007F-\u009F]/g, "")
    .replace(/\s+/g, " ")
    .trim();

const initialsOf = (name) => {
  const parts = cleanName(name).split(/\s+/).filter(Boolean).slice(0, 2);
  return parts.map((part) => part[0].toUpperCase()).join("") || "?";
};
import {
  ensureRegisteredKey,
  ensureV3Identity,
  encryptForRecipients,
  decryptEnvelope,
  decryptFilePayload,
  getEnvelope,
  getLocalKeyPair,
  parseFileMessageContent,
  buildFileMessageContent,
  wrapFileKeyForDevices,
  unwrapFileKeyFromDevice,
} from "../services/e2eCrypto";
import { ensureDeliveredFile } from "../services/incomingFiles";
import { FileKey } from "../services/fileCrypto.mjs";
import { uploadMcf2File, downloadMcf2File } from "../services/mcf2Transport";
import {
  buildDeviceBundle,
  openDeviceEnvelope,
  ChatReplayGuard,
  V3ChatError,
} from "../services/v3Chat";
import { ENVELOPE_V3 } from "../services/envelopeV3.mjs";
import {
  ratchetEnabled,
  setRatchetEnabled,
} from "../services/ratchetService";
import {
  ratchetPeerFor,
  parseRatchetPayload,
  encryptRatchetPayload,
  decryptRatchetPayload,
} from "../services/ratchetChat";
import {
  configureOlm,
  createIndexedDbStore,
  ensureOlmDevice,
  encryptOlm,
  decryptOlm,
  chooseAlg,
} from "../services/olmCrypto";
import { ensureMlsRegistered, getMlsClient, relayRequest, MLS_ENABLED } from "../services/mlsRuntime";
import { addMissingDevices, chatMlsGroupId, ensureChatGroup, sendChatMessage, syncChatMessages } from "../services/mlsChat.mjs";

// Olm (olm-v1) работает рядом с x25519-box: алгоритм чата выбирает chooseAlg
// (olm только если у ВСЕХ участников есть ключ olm-v1). В dev-сборке включён
// по умолчанию, в production — только явным VITE_OLM=1; VITE_OLM=0
// выключает его и в dev.
const OLM_ENABLED =
  import.meta.env.VITE_OLM === "1" ||
  (import.meta.env.DEV && import.meta.env.VITE_OLM !== "0");
if (OLM_ENABLED) configureOlm({ api, store: createIndexedDbStore() });

const PAGE_SIZE = 50;
const RENDER_CAP = 300;

// Локальное состояние E2EE v3: номер сообщения (seq) на чат и окно
// воспроизведения на пару «чат + отправитель». Оба живут в localStorage:
// без них после перезагрузки страницы повторная доставка не отличима от нового
// сообщения, а seq-окно отправителя пришлось бы начинать заново.
const V3_STORAGE_PREFIX = "medchat.v3.";

function readV3Guard(userId) {
  try {
    const raw = localStorage.getItem(V3_STORAGE_PREFIX + "replay." + userId);
    return new ChatReplayGuard(raw ? JSON.parse(raw) : {});
  } catch (e) {
    return new ChatReplayGuard({});
  }
}

function saveV3Guard(userId, guard) {
  try {
    localStorage.setItem(V3_STORAGE_PREFIX + "replay." + userId, JSON.stringify(guard.toJSON()));
  } catch (e) {
    // Переполнение хранилища не должно мешать чтению уже расшифрованного.
  }
}

function nextV3Seq(chatId) {
  const key = V3_STORAGE_PREFIX + "seq." + chatId;
  let current = 0;
  try {
    current = Number(localStorage.getItem(key)) || 0;
  } catch (e) {
    current = 0;
  }
  const next = current + 1;
  try {
    localStorage.setItem(key, String(next));
  } catch (e) {
    // Без записи seq повторится и получатель отклонит сообщение как replay —
    // лучше показать ошибку отправки, чем молча отправить нечитаемое.
    throw new Error("Не удалось сохранить счётчик сообщений E2EE. Освободите место в браузере.");
  }
  return next;
}

// Участники чата (зеркало desktop ui/index.html): doctor/patient -> userId.
function chatParticipants(chat) {
  const ids = [];
  if (chat && chat.doctor) ids.push(chat.doctor.userId || (chat.doctor.user && chat.doctor.user.id));
  if (chat && chat.patient) ids.push(chat.patient.userId || (chat.patient.user && chat.patient.user.id));
  return ids.filter(Boolean).map(String);
}

function uniqueIds(list) {
  return [...new Set((list || []).map(String))];
}

// Самый свежий активный ключ каждого участника (реестр отсортирован ASC).
// alg: берутся только ключи этого алгоритма (ключ olm-v1 нельзя использовать
// как x25519-box и наоборот).
function latestKeysPerUser(keys, alg) {
  const latest = {};
  (keys || []).forEach((k) => {
    if (alg && (k.algorithm || "x25519-box") !== alg) return;
    latest[String(k.userId)] = k;
  });
  return latest;
}

// Алгоритм чата: olm-v1, только если он есть у всех участников.
function planEncryption(chatData, myUserId, keys, participantIdsOverride) {
  const sourceParticipants = Array.isArray(participantIdsOverride)
    ? participantIdsOverride
    : chatParticipants(chatData);
  const participants = uniqueIds(sourceParticipants.concat([myUserId]));
  const alg = OLM_ENABLED ? chooseAlg(keys, participants) : "x25519-box";
  const latest = latestKeysPerUser(keys, alg);
  const complete = participants.every((uid) => latest[uid] && latest[uid].publicKey);
  return { participants, alg, latest, complete };
}

// Отображаемый текст: E2E-конверт расшифровывается на устройстве;
// ratchet — расшифровка своей сессией; mc:2 — честные плашки; ошибка
// расшифровки — честная плашка.
// keys: ключи чата (для olm-v1 нужен identity key отправителя).
// v3: конверт подписан на устройство отправителя и адресован конкретным
// устройствам получателей. Своё сообщение отправитель для себя не шифрует,
// поэтому собственный текст берётся из локального состояния, а не из конверта.
function decorateV3Message(m, env, myUserId, keys, chatId, v3) {
  const own = String(m.senderId) === String(myUserId);
  const envelopes = Array.isArray(env.envelopes) ? env.envelopes : [];
  const mine = v3 && v3.keyId ? envelopes.find((e) => e.to === v3.keyId) : null;
  if (!mine) {
    return {
      ...m,
      displayText: own
        ? "E2EE v3: отправлено с этого устройства"
        : "Сообщение адресовано другому устройству (здесь не расшифровывается)",
      e2e: true,
      e2eV3: true,
    };
  }
  if (!v3.identity) {
    return { ...m, displayText: "Ключ этого устройства недоступен", e2e: true, e2eV3: true };
  }
  const sender = (keys || []).find(
    (k) => String(k.userId) === String(m.senderId) && k.keyId === env.from
  );
  if (!sender || !sender.signingPublicKey) {
    return { ...m, displayText: "Нет ключа подписи отправителя", e2e: true, e2eV3: true };
  }
  try {
    const plain = openDeviceEnvelope({
      envelope: mine,
      identity: v3.identity,
      senderSigningPublicKey: sender.signingPublicKey,
      keyId: v3.keyId,
      chatId,
      guard: v3.guard,
    });
    if (v3.persist) v3.persist();
    // Подпись проверена и текст получен: только такую копию можно архивировать
    // и подтверждать релею.
    return { ...m, displayText: plain, e2e: true, e2eV3: true, verified: true };
  } catch (e) {
    const replay = e instanceof V3ChatError && e.code === "Replay";
    return {
      ...m,
      displayText: replay
        ? "Повторная доставка отклонена (E2EE v3)"
        : "Не удалось расшифровать (E2EE v3): " + (e.message || "ошибка"),
      e2e: true,
      e2eV3: true,
    };
  }
}

const ENVELOPE_DECORATORS = new Map([[ENVELOPE_V3, decorateV3Message]]);

async function decorateMessage(m, myUserId, keys, chatId, v3) {
  const env = getEnvelope(m);
  if (!env) {
    return { ...m, displayText: m.content || "", e2e: false };
  }
  const decorateVersion = ENVELOPE_DECORATORS.get(env.v);
  if (decorateVersion) return decorateVersion(m, env, myUserId, keys, chatId, v3);
  let plain = null;
  try {
    if (env.alg === "olm-v1") {
      const mine = String(m.senderId) === String(myUserId);
      const sender = (keys || []).find(
        (k) => String(k.userId) === String(m.senderId) && k.keyId === env.from && k.algorithm === "olm-v1"
      );
      if (OLM_ENABLED && (mine || sender)) {
        plain = await decryptOlm(env, {
          myUserId,
          senderUserId: m.senderId,
          senderIdentityKey: sender ? sender.publicKey : undefined,
          messageId: m.id,
        });
      }
    } else {
      plain = await decryptEnvelope(env, myUserId);
    }
  } catch (e) {
    plain = null;
  }
  let displayText = "Зашифрованное сообщение";
  // x25519-box адресует конверт конкретным устройствам: если моей коробки нет,
  // сообщение зашифровано для другого устройства и здесь не расшифруется.
  const boxForMe = env.alg === "olm-v1" ? null : Boolean(env.boxes && env.boxes[myUserId]);
  if (boxForMe === false) {
    displayText = "Сообщение с другого устройства (здесь не расшифровывается)";
  }
  let ratchet = false;
  let fileAttachment = null;
  if (plain !== null && typeof plain === "string" && plain !== "") {
    const ratchetPayload = parseRatchetPayload(plain);
    if (ratchetPayload) {
      ratchet = true;
      if (String(m.senderId) === String(myUserId)) {
        displayText = "Double Ratchet: сообщение отправлено с этого устройства";
      } else {
        const senderKey = (keys || []).find(
          (k) => String(k.userId) === String(m.senderId) && k.keyId === ratchetPayload.k
        );
        try {
          displayText = await decryptRatchetPayload({
            chatId,
            myUserId,
            payload: ratchetPayload,
            sender: { userId: String(m.senderId), publicKey: senderKey && senderKey.publicKey },
          });
        } catch (ratchetError) {
          displayText = "Double Ratchet: это сообщение не расшифровалось на этом устройстве";
        }
      }
    } else {
      const file = parseFileMessageContent(plain);
      if (file) {
        fileAttachment = file;
        displayText = file.text + " (файл внутри E2E)";
      } else {
        displayText = plain;
      }
    }
  }
  if (plain === null && boxForMe !== false) {
    displayText = "Не удалось расшифровать на этом устройстве";
  }
  return { ...m, displayText, e2e: true, ratchet, fileAttachment, verified: plain !== null && boxForMe !== false };
}

// Тон статуса доставки: смысл несёт слово, цвет только поддерживает (DESIGN.md §10).
const statusTone = (label) => {
  if (!label) return "";
  if (label.startsWith("Прочитано")) return "msg-status--read";
  if (label.startsWith("Принято")) return "msg-status--delivered";
  if (label.startsWith("Ошибка") || label.startsWith("Не доставлено")) return "msg-status--failed";
  return "msg-status--pending";
};

const ChatPage = () => {
  const { chatId } = useParams();
  const navigate = useNavigate();
  const { user } = useAuth();
  const [messages, setMessages] = useState([]);
  const [deletingEverywhereId, setDeletingEverywhereId] = useState(null);
  const [downloadingFileId, setDownloadingFileId] = useState(null);
  const [highlightedIds, setHighlightedIds] = useState(() => new Set());
  const [messageStatuses, setMessageStatuses] = useState({});
  const [chat, setChat] = useState(null);
  const [text, setText] = useState("");
  const [aiSummaryOpen, setAiSummaryOpen] = useState(false);
  const [aiSummaryText, setAiSummaryText] = useState("");
  const [aiSummaryConsent, setAiSummaryConsent] = useState(false);
  const [aiSummaryBusy, setAiSummaryBusy] = useState(false);
  const [aiSummaryError, setAiSummaryError] = useState("");
  const [error, setError] = useState("");
  const [sending, setSending] = useState(false);
  const [pendingFile, setPendingFile] = useState(null);
  const [fileUploadProgress, setFileUploadProgress] = useState(null);
  const fileInputRef = useRef(null);
  const [chatKeys, setChatKeys] = useState([]);
  const [chatE2e, setChatE2e] = useState(false);
  const [ratchetOn, setRatchetOnState] = useState(() => ratchetEnabled(chatId));
  const [ratchetNotice, setRatchetNotice] = useState("");
  const [participantError, setParticipantError] = useState("");
  const [mlsStatus, setMlsStatus] = useState(null);
  const [mlsNotice, setMlsNotice] = useState("");
  const [keyRegistrationError, setKeyRegistrationError] = useState("");
  const [keyFetchError, setKeyFetchError] = useState("");
  const [diagnosticCopyStatus, setDiagnosticCopyStatus] = useState("");
  const participantIdsRef = useRef([]);
  const diagnosticEventsRef = useRef([]);
  const [callPeerId, setCallPeerId] = useState(null);
  const [call, setCall] = useState(null);
  const [incomingCall, setIncomingCall] = useState(null);
  const [callNotice, setCallNotice] = useState("");
  const [callMuted, setCallMuted] = useState(false);
  const [callVideoOn, setCallVideoOn] = useState(false);
  const callSessionRef = useRef(null);
  const remoteMediaRef = useRef(null);
  const remoteStreamRef = useRef(null);
  const [participantCount, setParticipantCount] = useState(0);
  const [participantNames, setParticipantNames] = useState({});
  const [groupCall, setGroupCall] = useState(null);
  const [incomingGroupCall, setIncomingGroupCall] = useState(null);
  const [groupCallNotice, setGroupCallNotice] = useState("");
  const [groupCallMuted, setGroupCallMuted] = useState(false);
  const groupCallRef = useRef(null);

  const recordDiagnostic = useCallback((event, details = {}) => {
    const sanitize = (value) => String(value)
      .replace(/Bearer\s+[^\s,;]+/gi, "Bearer [redacted]")
      .replace(/(token|password|secret|authorization)\s*[:=]\s*[^\s,;]+/gi, "$1=[redacted]")
      .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, "[email]")
      .replace(/\b[0-9a-f]{32,}\b/gi, "[id]")
      .slice(0, 140);
    const safeDetails = {};
    Object.entries(details).forEach(([key, value]) => {
      if (value !== undefined && value !== null) safeDetails[key] = sanitize(value);
    });
    diagnosticEventsRef.current = [
      ...diagnosticEventsRef.current,
      { at: new Date().toISOString(), event: sanitize(event), details: safeDetails },
    ].slice(-100);
  }, []);

  const copyDiagnostics = async () => {
    const rows = [
      "Loomed web diagnostics",
      "time=" + new Date().toISOString(),
      "origin=" + window.location.origin,
      "userAgent=" + String(navigator.userAgent || "unknown").slice(0, 180),
      "appVersion=" + (import.meta.env.VITE_APP_VERSION || "dev"),
      "chat=…" + String(chatId || "").slice(-6),
      "role=" + (user?.role || "unknown"),
      "participantCount=" + participantIdsRef.current.length,
      "keyRecords=" + keysRef.current.length,
      "keyOwners=" + new Set(keysRef.current.map((key) => String(key.userId))).size,
      "",
      "events:",
      ...diagnosticEventsRef.current.map((entry) =>
        entry.at + " " + entry.event + " " + JSON.stringify(entry.details)
      ),
    ];
    const payload = rows.join("\n");
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(payload);
      } else {
        const field = document.createElement("textarea");
        field.value = payload;
        field.style.position = "fixed";
        field.style.opacity = "0";
        document.body.appendChild(field);
        field.select();
        const copied = document.execCommand("copy");
        field.remove();
        if (!copied) throw new Error("clipboard unavailable");
      }
      setDiagnosticCopyStatus("Диагностика скопирована");
      recordDiagnostic("diagnostics_copied");
    } catch (copyError) {
      setDiagnosticCopyStatus("Не удалось скопировать. Проверьте разрешение буфера обмена.");
    }
  };
  // Длинные чаты: сколько ещё старых осталось на сервере и где окно рендера.
  const [remainingOlder, setRemainingOlder] = useState(0);
  const [viewStart, setViewStart] = useState(0);
  const [loadingOlder, setLoadingOlder] = useState(false);
  // Пометки врача о госте + слияние с предыдущим чатом пациента.
  const [mergeOpen, setMergeOpen] = useState(false);
  const [mergeList, setMergeList] = useState([]);
  const [mergeBusy, setMergeBusy] = useState(false);
  const [mergeError, setMergeError] = useState("");
  const [threadState, setThreadState] = useState("idle");
  const bottomRef = useRef(null);
  const containerRef = useRef(null);
  const socketRef = useRef(null);
  const anchorRef = useRef(null);
  const scrollBottomRef = useRef(true);
  const keysRef = useRef([]);
  const v3Ref = useRef(null);

  // Тумблер Double Ratchet: доступен только в чате один-на-один на x25519-box,
  // когда у обоих есть зарегистрированные ключи.
  const ratchetPeer = useMemo(() => {
    if (!user || !user.id || !chat || !chatKeys.length) return null;
    const ids = participantIdsRef.current;
    if (!ids || ids.length !== 2) return null;
    return ratchetPeerFor(planEncryption(chat, user.id, chatKeys, ids), user.id);
  }, [user, chat, chatKeys]);

  useEffect(() => {
    setRatchetOnState(ratchetEnabled(chatId));
    setRatchetNotice("");
  }, [chatId]);

  // Полный состав участников берём с серверного endpoint, который учитывает
  // и владельцев doctor/patient-профилей в старых чатах без ChatParticipant.
  const refreshParticipants = useCallback(async () => {
    try {
      const response = await api.get("/api/chats/" + chatId + "/participants");
      const rows = Array.isArray(response) ? response : ((response && response.data) || []);
      const ids = uniqueIds(rows.map((row) => row.userId || (row.user && row.user.id)).filter(Boolean));
      if (ids.length < 2) {
        recordDiagnostic("participants_invalid", { count: ids.length });
        throw new Error("Сервер вернул неполный состав участников чата.");
      }
      if (!user || !user.id || !ids.includes(String(user.id))) {
        recordDiagnostic("current_user_not_participant", { count: ids.length });
        throw new Error("Ваш аккаунт не найден среди участников этого чата.");
      }
      participantIdsRef.current = ids;
      setParticipantCount(ids.length);
      const names = {};
      for (const row of rows) {
        const rowId = row.userId || (row.user && row.user.id);
        if (!rowId) continue;
        const rowUser = row.user || {};
        names[String(rowId)] = [rowUser.firstName, rowUser.lastName].filter(Boolean).join(" ").trim();
      }
      setParticipantNames(names);
      const peer = ids.length === 2 ? ids.find((id) => String(id) !== String(user.id)) : null;
      setCallPeerId(peer ? String(peer) : null);
      setParticipantError("");
      recordDiagnostic("participants_loaded", { count: ids.length, currentUserIncluded: true });
      return ids;
    } catch (error) {
      setParticipantCount(0);
      recordDiagnostic("participants_fetch_failed", { reason: error.message || "unknown" });
      throw error;
    }
  }, [chatId, user, recordDiagnostic]);

  // При сетевой ошибке не используем старый реестр как будто он актуален.
  // Идентичность v3 (ключ подписи + опциональный ML-KEM) и окно replay.
  // Ошибка здесь не блокирует чат: без неё отправка честно уходит в v1.
  const loadV3Context = useCallback(async () => {
    if (!user || !user.id) return null;
    try {
      const identity = await ensureV3Identity(user.id);
      const pair = await getLocalKeyPair(user.id);
      const guard = readV3Guard(user.id);
      v3Ref.current = {
        identity,
        keyId: pair ? pair.keyId : null,
        guard,
        persist: () => saveV3Guard(user.id, guard),
      };
      return v3Ref.current;
    } catch (e) {
      v3Ref.current = null;
      recordDiagnostic("v3_identity_failed", { reason: e.message || "unknown" });
      return null;
    }
  }, [user, recordDiagnostic]);

  const refreshKeys = useCallback(async () => {
    try {
      const resp = await api.get("/api/chats/" + chatId + "/keys");
      const keys = (resp && resp.data) || [];
      keysRef.current = keys;
      setChatKeys(keys);
      setKeyFetchError("");
      recordDiagnostic("keys_loaded", {
        records: keys.length,
        owners: new Set(keys.map((key) => String(key.userId))).size,
      });
      return keys;
    } catch (e) {
      setKeyFetchError(e.message || "Не удалось загрузить ключи чата.");
      recordDiagnostic("keys_fetch_failed", { reason: e.message || "unknown" });
      return null;
    }
  }, [chatId, recordDiagnostic]);

  const loadChat = useCallback(async () => {
    try {
      const data = await api.get("/api/chats/" + chatId);
      const chatData = data.data || data;
      setChat(chatData);

      // Ключи чата + решение, возможен ли E2E (зеркало desktop): у КАЖДОГО
      // участника (включая отправителя) должен быть активный ключ.
      let e2e = false;
      let keys = [];
      let participants = [];
      if (user && user.id) {
        try {
          participants = await refreshParticipants();
        } catch (participantLoadError) {
          participantIdsRef.current = [];
          setCallPeerId(null);
          setParticipantError(participantLoadError.message || "Не удалось получить состав участников.");
        }
        // Ключ olm-v1 этого устройства должен быть в реестре до запроса ключей чата.
        if (OLM_ENABLED) {
          try {
            await ensureOlmDevice(user.id);
          } catch (e) {
            // без olm чат работает на x25519-box
          }
        }
        // MLS (OpenMLS wasm): KeyPackage один раз на устройство, без блокировки чата.
        try {
          await ensureMlsRegistered(user.id);
        } catch (e) {
          // без MLS чат работает на envelope v3
        }
        try {
          const resp = await api.get("/api/chats/" + chatId + "/keys");
          keys = (resp && resp.data) || [];
          setKeyFetchError("");
        } catch (e) {
          keys = [];
          setKeyFetchError(e.message || "Не удалось загрузить ключи чата.");
        }
        e2e = participants.length >= 2 && planEncryption(chatData, user.id, keys, participants).complete;
      }
      keysRef.current = keys;
      setChatKeys(keys);
      setChatE2e(e2e);
      if (user && user.id) await loadV3Context();

      // Последняя страница истории (сервер отдаёт хронологию). Раньше здесь
      // был лишний .reverse() — сообщения рисовались новыми сверху.
      const msgs = await api.get("/api/chats/" + chatId + "/messages?limit=" + PAGE_SIZE);
      let list = msgs.data || [];
      // Локальный архив: релей уже мог удалить доставленное, но копия на этом
      // устройстве остаётся и проходит ту же проверку при показе.
      const archived = await archivedMessages(chatId).catch(() => []);
      const merged = mergeArchived(list, archived);
      list = merged;
      if (user && user.id) {
        // Olm-сессия двигается по порядку: расшифровываем последовательно.
        const decorated = [];
        for (const m of list) decorated.push(await decorateMessage(m, user.id, keys, chatId, v3Ref.current));
        list = decorated;
      }
      setMessages(list);
      // Команды «удалить у обоих», накопленные, пока устройство было офлайн:
      // сначала локальное удаление из архива и открытого списка, затем ack.
      try {
        const { deleted, unacked, results } = await syncPendingDeletions(
          api,
          v3Ref.current && v3Ref.current.keyId,
          { deleteLocal: (id) => deleteFromArchive(id) }
        );
        traceDeletionResults(results);
        if (deleted.length) {
          setMessages((prev) => prev.filter((x) => !deleted.includes(x.id)));
        }
        for (const { command, error: ackError } of unacked) {
          recordDiagnostic("deletion_ack_failed", {
            messageId: command.messageId,
            reason: ackError && ackError.message ? ackError.message : "unknown",
          });
        }
      } catch (pendingError) {
        recordDiagnostic("deletion_pending_failed", { reason: pendingError.message || "unknown" });
      }
      setRemainingOlder(Math.max(0, ((msgs.pagination && msgs.pagination.total) || list.length) - list.length));
      if (user && user.id) {
        // Всё, что пришло с сервера и расшифровалось, дозаписываем в архив.
        const toArchive = merged.filter((row) => !archived.some((a) => a.id === row.id));
        if (toArchive.length) await archiveMessages(chatId, toArchive).catch(() => 0);
        // История, пришедшая по REST (устройство было офлайн), подтверждается
        // тем же порядком: запись уже в архиве → ack на релей. В архив кладём
        // исходную строку с конвертом, а не расшифрованную копию.
        const rawById = new Map(merged.map((row) => [row.id, row]));
        for (const row of list) {
          const raw = rawById.get(row.id);
          const env = raw ? getEnvelope(raw) : null;
          if (!env || !row.verified) continue;
          const outcome = await saveThenAck({
            save: () => archiveMessages(chatId, [raw]),
            ack: () =>
              api.post(`/api/messages/${row.id}/ack`, {
                deviceKeyId: deviceKeyForEnvelope(env, v3Ref.current && v3Ref.current.keyId),
              }),
          });
          if (!outcome.acked) {
            recordDiagnostic("relay_ack_failed", {
              messageId: row.id,
              reason: outcome.error && outcome.error.message ? outcome.error.message : "unknown",
            });
          }
        }
      }
      setViewStart(Math.max(0, list.length - RENDER_CAP));
      scrollBottomRef.current = true;
    } catch (err) {
      setError(err.message);
    }
  }, [chatId, user, refreshParticipants, loadV3Context]);

  // Подгрузить старшую страницу с сервера (курсор — createdAt самого
  // старого загруженного). Препенд + окно, позиция прокрутки — якорем.
  const loadOlder = useCallback(async () => {
    if (loadingOlder) return;
    const oldest = messages.length ? messages[0].createdAt : null;
    if (!oldest || remainingOlder <= 0) return;
    setLoadingOlder(true);
    try {
      const msgs = await api.get(
        "/api/chats/" + chatId + "/messages?limit=" + PAGE_SIZE + "&before=" + encodeURIComponent(oldest)
      );
      let older = msgs.data || [];
      if (older.length && user && user.id) {
        const decorated = [];
        for (const m of older) decorated.push(await decorateMessage(m, user.id, keysRef.current, chatId, v3Ref.current));
        older = decorated;
      }
      if (older.length) {
        const el = containerRef.current;
        anchorRef.current = el ? { top: el.scrollTop, height: el.scrollHeight } : null;
        setMessages((prev) => [...older, ...prev]);
        setViewStart((vs) => Math.max(0, vs + older.length - RENDER_CAP));
      }
      setRemainingOlder(Math.max(0, ((msgs.pagination && msgs.pagination.total) || 0) - older.length));
    } catch (err) {
      setError(err.message);
    } finally {
      setLoadingOlder(false);
    }
  }, [chatId, user, messages, remainingOlder, loadingOlder]);

  // «Показать более старые»: сначала окно по уже загруженным (без сети),
  // затем — страница с сервера.
  const showOlder = () => {
    if (viewStart > 0) {
      const el = containerRef.current;
      anchorRef.current = el ? { top: el.scrollTop, height: el.scrollHeight } : null;
      setViewStart((vs) => Math.max(0, vs - RENDER_CAP));
    } else {
      loadOlder();
    }
  };

  const toLatest = () => {
    setViewStart(Math.max(0, messages.length - RENDER_CAP));
    scrollBottomRef.current = true;
  };

  const clearRemoteMedia = useCallback(() => {
    if (remoteMediaRef.current) remoteMediaRef.current.srcObject = null;
    remoteStreamRef.current = null;
  }, []);

  useEffect(() => {
    // Не скрываем отказ регистрации ключа: без собственного ключа отправка
    // невозможна, даже если у собеседника ключ уже есть.
    if (user && user.id) {
      ensureRegisteredKey(user.id)
        .then(() => {
          setKeyRegistrationError("");
          recordDiagnostic("device_key_registered");
          loadChat();
        })
        .catch((registrationError) => {
          setKeyRegistrationError(registrationError.message || "Не удалось зарегистрировать ключ этого устройства.");
          recordDiagnostic("device_key_registration_failed", { reason: registrationError.message || "unknown" });
          loadChat();
        });
    } else {
      loadChat();
    }

    const socket = io(WS_URL, { auth: { token: getToken() }, withCredentials: true });
    socketRef.current = socket;
    // Состояние нити в шапке: установление, потеря, восстановление соединения.
    socket.on("connect", () => setThreadState((prev) => (prev === "lost" ? "ok" : "idle")));
    socket.io.on("reconnect_attempt", () => setThreadState("connecting"));
    socket.on("disconnect", (reason) => {
      if (reason && reason !== "io client disconnect") setThreadState("lost");
    });
    socket.emit("joinChat", chatId);
    socket.on("call:signal", (msg) => {
      if (!msg || String(msg.from) === String(user && user.id)) return;
      if (msg.kind !== "invite") return;
      const payload = msg.payload || {};
      if (callSessionRef.current) {
        socket.emit("call:signal", { chatId, callId: msg.callId, to: msg.from, kind: "decline", payload: {} }, () => {});
        return;
      }
      setIncomingCall({
        callId: msg.callId,
        from: String(msg.from),
        video: Boolean(payload.video),
        sdp: payload.sdp,
        pub: payload.pub,
        e2ee: payload.e2ee !== false,
      });
    });
    socket.on("call:group", (msg) => {
      if (!msg || msg.kind !== "group_join") return;
      if (String(msg.from) === String(user && user.id)) return;
      if (groupCallRef.current) return;
      setIncomingGroupCall({ callId: msg.callId, from: String(msg.from) });
    });
    socket.on("newMessage", async (message) => {
      // Собеседник мог зарегистрировать ключ после загрузки чата: для olm-v1
      // от неизвестного ключа перечитываем реестр.
      const env = getEnvelope(message);
      if (
        env &&
        env.alg === "olm-v1" &&
        !keysRef.current.some((k) => String(k.userId) === String(message.senderId) && k.keyId === env.from)
      ) {
        await refreshKeys();
      }
      const m = user && user.id ? await decorateMessage(message, user.id, keysRef.current, chatId, v3Ref.current) : message;
      // Автоскролл только если пользователь у нижнего края окна.
      const el = containerRef.current;
      if (el && el.scrollHeight - el.scrollTop - el.clientHeight < 160) {
        scrollBottomRef.current = true;
      }
      setMessages((prev) => (prev.some((x) => x.id === m.id) ? prev : [...prev, m]));
      if (env && m.verified) {
        // Релей удаляет копию по последнему ack: сначала запись в архив, потом
        // подтверждение. Без архива ack не уходит, иначе копий не останется.
        const outcome = await saveThenAck({
          save: () => archiveMessages(chatId, [message]),
          ack: () =>
            api.post(`/api/messages/${message.id}/ack`, {
              deviceKeyId: deviceKeyForEnvelope(env, v3Ref.current && v3Ref.current.keyId),
            }),
        });
        if (!outcome.acked) {
          recordDiagnostic(outcome.saved ? "relay_ack_failed" : "relay_archive_failed", {
            messageId: message.id,
            reason: outcome.error && outcome.error.message ? outcome.error.message : "unknown",
          });
        }
      }
    });
    socket.on("messageRead", () => loadChat());
    // Статусы приходят push-событием после подтверждения доставки на устройстве
    // собеседника: без него «Принято» появлялось бы только при перезагрузке.
    socket.on("messageStatus", (payload) => {
      if (!payload || String(payload.chatId) !== String(chatId)) return;
      if (!Array.isArray(payload.statuses)) return;
      setMessageStatuses((prev) => {
        const next = { ...prev };
        for (const row of payload.statuses) {
          if (row && row.messageId && row.status) next[String(row.messageId)] = row.status;
        }
        return next;
      });
    });
    // «Удалить у обоих»: сервер сигналит всем устройствам пользователя, поэтому
    // по сигналу забираем pending-список своего ключа, а не подтверждаем вслепую
    // чужой tombstone (сервер ответил бы 403).
    socket.on("messageDeletedEverywhere", async () => {
      try {
        const { deleted, unacked, results } = await syncPendingDeletions(
          api,
          v3Ref.current && v3Ref.current.keyId,
          { deleteLocal: (id) => deleteFromArchive(id) }
        );
        traceDeletionResults(results);
        if (deleted.length) {
          setMessages((prev) => prev.filter((x) => !deleted.includes(x.id)));
        }
        for (const { command, error: ackError } of unacked) {
          recordDiagnostic("deletion_ack_failed", {
            messageId: command.messageId,
            reason: ackError && ackError.message ? ackError.message : "unknown",
          });
        }
      } catch (syncError) {
        recordDiagnostic("deletion_sync_failed", { reason: syncError.message || "unknown" });
      }
    });

    return () => {
      if (callSessionRef.current) {
        callSessionRef.current.close(true);
        callSessionRef.current = null;
      }
      clearRemoteMedia();
      setCall(null);
      setIncomingCall(null);
      if (groupCallRef.current) {
        const activeGroupCall = groupCallRef.current;
        groupCallRef.current = null;
        try { activeGroupCall.mesh.stop(); } catch (cleanupError) { /* ignore */ }
        try { activeGroupCall.media.stop(); } catch (cleanupError) { /* ignore */ }
        try { activeGroupCall.session.leave(); } catch (cleanupError) { /* ignore */ }
        try { activeGroupCall.session.cleanup(); } catch (cleanupError) { /* ignore */ }
      }
      setGroupCall(null);
      setIncomingGroupCall(null);
      socket.emit("leaveChat", chatId);
      socket.disconnect();
    };
  }, [chatId, loadChat, refreshKeys, user, recordDiagnostic, clearRemoteMedia]);

  // Якорь прокрутки после препенда старших/сдвига окна: контент вырос
  // сверху — компенсируем разницей высот, позиция чтения сохраняется.
  useEffect(() => {
    const el = containerRef.current;
    if (el && anchorRef.current) {
      el.scrollTop = anchorRef.current.top + (el.scrollHeight - anchorRef.current.height);
      anchorRef.current = null;
    }
  }, [messages, viewStart]);

  // Автоскролл вниз: только начальная загрузка, «К последним», отправка
  // или новое сообщение у нижнего края — не во время чтения истории.
  useEffect(() => {
    if (scrollBottomRef.current) {
      bottomRef.current && bottomRef.current.scrollIntoView({ behavior: "smooth" });
      scrollBottomRef.current = false;
    }
  }, [messages]);

  const retryKeyRegistration = async () => {
    if (!user || !user.id) return;
    setKeyRegistrationError("");
    setError("");
    try {
      await ensureRegisteredKey(user.id);
      await loadChat();
    } catch (registrationError) {
      setKeyRegistrationError(registrationError.message || "Не удалось зарегистрировать ключ этого устройства.");
    }
  };

  // «Удалить у обоих» доступно отправителю сообщения в чате с двумя и более
  // участниками; подпись ставит ключ этого устройства.
  const canDeleteEverywhere = (m) => {
    if (!user || !user.id || !m || !m.id) return false;
    const senderId = m.senderId || (m.sender && m.sender.id);
    return String(senderId) === String(user.id) && !m.deletedEverywhere;
  };

  // Файл скачивается и расшифровывается на устройстве: сервер отдаёт только
  // шифртекст. Байты попадают в IndexedDB и только потом уходит ack — порядок
  // держит incomingFiles.ensureDeliveredFile, поэтому здесь его не дублируем.
  const handleDownloadFile = async (m) => {
    const target = (m.files && m.files[0]) || null;
    if (!target) {
      setError("Файл этого сообщения недоступен: сервер не вернул вложение");
      return;
    }
    const apiPath = (url) => {
      if (!/^https?:\/\//i.test(url)) return url;
      try {
        const parsed = new URL(url);
        return parsed.pathname + parsed.search;
      } catch (e) {
        return url;
      }
    };
    const chunked = !!(target.metadata && target.metadata.chunked);
    let chunkedKey = m.fileAttachment ? m.fileAttachment.mcf2Key : null;
    if (chunked && !chunkedKey) {
      const ctx = v3Ref.current;
      if (ctx && ctx.keyId && ctx.identity && ctx.identity.x25519SecretKey) {
        try {
          const chunks = await api.get(`/api/files/${encodeURIComponent(target.id)}/chunks`);
          const wrapped = (chunks && chunks.manifest && chunks.manifest.wrappedKeys) || [];
          const own = wrapped.find((entry) => entry && entry.keyId === ctx.keyId && entry.alg === "x25519-box");
          if (own) chunkedKey = unwrapFileKeyFromDevice(own, ctx.identity.x25519SecretKey);
        } catch (unwrapError) {
          chunkedKey = null;
        }
      }
    }
    if (chunked && !chunkedKey) {
      setError("Файл не расшифровался на этом устройстве");
      return;
    }
    setDownloadingFileId(m.id);
    setError("");
    try {
      const result = await ensureDeliveredFile({
        item: {
          id: m.id,
          content: m.fileAttachment ? m.fileAttachment.text : (target.originalFilename || target.filename || m.displayText),
          fileKey: !chunked && m.fileAttachment ? m.fileAttachment.fileKey : null,
          fileMimeType: m.fileAttachment ? m.fileAttachment.mimeType : (target.mimeType || null),
        },
        file: { ...target, url: apiPath(target.url || target.uri || "") },
        deviceKeyId: v3Ref.current && v3Ref.current.keyId,
        request: (path, body) => api.post(path, body),
        decrypt: async (url, fileKey) => {
          const { blob } = await api.bytes(url, { auth: true });
          return decryptFilePayload(new Uint8Array(await blob.arrayBuffer()), fileKey);
        },
        fetchBytes: async (url) => {
          if (chunked) {
            const { bytes } = await downloadMcf2File({ fileId: target.id, key: chunkedKey });
            return bytes;
          }
          const { blob } = await api.bytes(url, { auth: true });
          return new Uint8Array(await blob.arrayBuffer());
        },
      });
      if (!result || !result.blob) {
        setError("Файл не расшифровался на этом устройстве");
        return;
      }
      const objectUrl = URL.createObjectURL(result.blob);
      const link = document.createElement("a");
      link.href = objectUrl;
      link.download = result.name || target.originalName || "file";
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(objectUrl), 10000);
    } catch (downloadError) {
      setError("Файл не сохранён: " + (downloadError.message || "ошибка хранилища"));
    } finally {
      setDownloadingFileId(null);
    }
  };

  const handleDeleteEverywhere = async (m) => {
    setDeletingEverywhereId(m.id);
    try {
      // Команда подписывается Ed25519-ключом устройства; без v3-идентичности
      // сервер её не примет — не отправляем и не удаляем ничего.
      const identity = v3Ref.current && v3Ref.current.identity;
      if (!identity || !identity.signingSecretKey) {
        throw new Error("Удаление недоступно: устройство не имеет ключа подписи");
      }
      const keyId = v3Ref.current.keyId;
      if (!keyId) {
        throw new Error("Удаление недоступно: устройство не зарегистрировано");
      }
      const chatIdForCommand = m.chatId || chatId;
      const traceId = createTraceId("del");
      try {
        await requestDeleteEverywhere(api, m.id, {
          commandId: crypto.randomUUID(),
          signingSecretKey: identity.signingSecretKey,
          keyId,
          userId: user.id,
          chatId: chatIdForCommand,
        });
      } catch (requestError) {
        traceEvent({
          traceId,
          component: "deletion",
          eventType: "deletion.requested",
          result: "error",
          errorCode: "DELETE_REQUEST_FAILED",
        });
        throw requestError;
      }
      traceEvent({
        traceId,
        component: "deletion",
        eventType: "deletion.requested",
        result: "ok",
      });
      // Своя копия тоже удаляется: «у обоих» значит у обоих, включая отправителя.
      await deleteFromArchive(m.id);
      traceEvent({
        traceId,
        component: "deletion",
        eventType: "deletion.applied",
        result: "ok",
      });
      setMessages((prev) => prev.filter((x) => x.id !== m.id));
      recordDiagnostic("delete_everywhere_requested", { messageId: m.id });
    } catch (err) {
      recordDiagnostic("delete_everywhere_failed", { messageId: m.id, reason: err.message || "unknown" });
      setError(err.message);
    } finally {
      setDeletingEverywhereId(null);
    }
  };

  // Подсветка триггеров — только локальное состояние: текст не уходит на сервер.
  const toggleHighlight = (messageId) => {
    setHighlightedIds((prev) => {
      const next = new Set(prev);
      if (next.has(messageId)) next.delete(messageId);
      else next.add(messageId);
      return next;
    });
  };

  const isMlsChat = !!(chat && (chat.type === "group" || (chat.metadata && chat.metadata.mls)));
  const isGroupChat = !!(chat && chat.type === "group") || participantCount > 2;

  useEffect(() => {
    if (!user || !user.id || !chat || !isMlsChat) {
      setMlsStatus(null);
      setMlsNotice("");
      return undefined;
    }
    let cancelled = false;
    let timer = null;
    const merge = (result) => {
      const incoming = (result && result.messages) || [];
      if (incoming.length === 0) return;
      setMessages((prev) => {
        const known = new Set(prev.map((m) => m.id));
        const fresh = incoming.filter((m) => !known.has(m.id));
        return fresh.length ? [...prev, ...fresh] : prev;
      });
    };
    const run = async () => {
      try {
        setMlsStatus("syncing");
        if (!MLS_ENABLED) throw new Error("MLS выключен в этой сборке");
        await ensureMlsRegistered(user.id);
        const ctx = await getMlsClient(user.id);
        if (!ctx) throw new Error("MLS недоступен на этом устройстве");
        const gid = chatMlsGroupId(chat);
        const joined = await ensureChatGroup({ client: ctx.client, request: relayRequest, chatId, mlsGroupId: gid });
        if (cancelled) return;
        if (!joined.joined) {
          setMlsStatus("needs_invite");
          setMlsNotice("Устройство ещё не в MLS-группе. Ожидаем приглашение от участника.");
          return;
        }
        const syncOnce = async () => {
          let result = await syncChatMessages({ client: ctx.client, mlsGroupId: gid, chatId });
          if (result && result.failed && result.failed.code === "EPOCH_MISMATCH") {
            await addMissingDevices({ client: ctx.client, request: relayRequest, chatId, mlsGroupId: gid }).catch(() => null);
            result = await syncChatMessages({ client: ctx.client, mlsGroupId: gid, chatId });
          }
          if (!cancelled) merge(result);
          return result;
        };
        const first = await syncOnce();
        if (cancelled) return;
        setMlsStatus("ready");
        setMlsNotice(first && first.failed ? "Часть сообщений ожидает синхронизации эпох." : "");
        timer = setInterval(() => {
          syncOnce().catch(() => null);
        }, 4000);
      } catch (err) {
        if (!cancelled) {
          setMlsStatus("error");
          setMlsNotice(err.message || "Ошибка MLS-синхронизации");
        }
      }
    };
    run();
    return () => {
      cancelled = true;
      if (timer) clearInterval(timer);
    };
  }, [chatId, user, chat, isMlsChat]);

  const handleFilePick = (event) => {
    const picked = event.target.files && event.target.files[0];
    event.target.value = "";
    if (!picked) return;
    if (!picked.size) {
      setError("Пустой файл нельзя отправить");
      return;
    }
    setError("");
    setPendingFile(picked);
  };

  // Вложение шифруется по чанкам MCF2 в браузере; сервер получает только
  // шифртекст и манифест с ключом, упакованным под устройства участников.
  const sendPendingFile = async (file) => {
    if (!user || !user.id || !chat) throw new Error("Нужно войти в аккаунт и открыть чат");
    if (isMlsChat) throw new Error("Отправка файлов в MLS-чатах пока недоступна");
    const freshParticipants = await refreshParticipants();
    const freshKeys = await refreshKeys();
    if (!freshKeys) throw new Error("Не удалось загрузить реестр ключей. Проверьте соединение и повторите отправку.");
    const plan = planEncryption(chat, user.id, freshKeys, freshParticipants);
    if (!plan.latest[String(user.id)]) {
      throw new Error("Ключ шифрования этого устройства не зарегистрирован. Проверьте соединение и повторите загрузку чата.");
    }
    const missingParticipants = plan.participants.filter(
      (participantId) => !plan.latest[String(participantId)] || !plan.latest[String(participantId)].publicKey
    );
    if (missingParticipants.length) {
      throw new Error("У " + missingParticipants.length + " участника(ов) нет активного ключа шифрования.");
    }
    const devices = [];
    for (const uid of plan.participants) {
      const active = (freshKeys || []).filter(
        (key) =>
          String(key.userId) === String(uid) &&
          (key.algorithm || "x25519-box") === "x25519-box" &&
          key.publicKey
      );
      const chosen = active.length ? active : [plan.latest[uid]];
      for (const key of chosen) {
        devices.push({
          userId: String(uid),
          keyId: key.keyId,
          publicKey: key.publicKey,
          signingPublicKey: key.signingPublicKey || null,
          pqPublicKey: key.pqPublicKey || null,
        });
      }
    }
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (!bytes.length) throw new Error("Пустой файл нельзя отправить");
    const key = FileKey.generate();
    const wrappedKeys = wrapFileKeyForDevices(key.export(), devices);
    if (!wrappedKeys.length) {
      throw new Error("Нет активных x25519-ключей устройств для упаковки ключа файла.");
    }
    const uploaded = await uploadMcf2File({
      bytes,
      key,
      wrappedKeys,
      originalFilename: file.name || "Файл",
      mimeType: file.type || "application/octet-stream",
      chatId,
      category: "document",
      deleteAfterDays: Math.min(30, Math.max(1, Number(chat.fileRetentionDays) || 3)),
      onProgress: (index, total) =>
        setFileUploadProgress(total ? Math.min(100, Math.round(((index + 1) / total) * 100)) : null),
    });
    const outgoingText = buildFileMessageContent(file.name || "Файл", key.export(), file.type || "");
    if (!outgoingText) {
      try { await api.delete("/api/files/" + uploaded.id); } catch (cleanupError) { /* best-effort */ }
      throw new Error("Не удалось сформировать файловое сообщение.");
    }
    let envelope = null;
    let usedV3 = false;
    const v3Ready = devices.length > 0 && devices.every((d) => d.signingPublicKey);
    if (v3Ready) {
      const ctx = v3Ref.current || (await loadV3Context());
      if (ctx && ctx.identity) {
        envelope = buildDeviceBundle({
          chatId,
          sender: {
            userId: String(user.id),
            keyId: plan.latest[String(user.id)].keyId,
            signingSecretKey: ctx.identity.signingSecretKey,
          },
          devices,
          plaintext: outgoingText,
          seq: nextV3Seq(chatId),
        });
        usedV3 = true;
      }
    }
    if (!envelope) {
      envelope = encryptForRecipients(
        outgoingText,
        devices.map((d) => ({ userId: d.userId, keyId: d.keyId, publicKey: d.publicKey }))
      );
    }
    if (!envelope) {
      try { await api.delete("/api/files/" + uploaded.id); } catch (cleanupError) { /* best-effort */ }
      throw new Error("Не удалось сформировать E2E-конверт. Файл не отправлен.");
    }
    let message;
    try {
      const data = await api.post("/api/chats/" + chatId + "/messages", {
        content: "",
        type: "file",
        envelope,
        attachments: [uploaded.id],
      });
      const raw = data.data || data;
      message = await decorateMessage(raw, user.id, keysRef.current, chatId, v3Ref.current);
    } catch (postError) {
      try { await api.delete("/api/files/" + uploaded.id); } catch (cleanupError) { /* best-effort */ }
      throw postError;
    }
    const displayName = file.name || "Файл";
    message.fileAttachment = {
      name: displayName,
      text: displayName,
      mimeType: file.type || null,
      mcf2Key: key.export(),
      fileKey: null,
    };
    message.displayText = displayName + " (файл внутри E2E)";
    if (usedV3) message.e2eV3 = true;
    scrollBottomRef.current = true;
    setMessages((prev) => (prev.some((x) => x.id === message.id) ? prev : [...prev, message]));
    recordDiagnostic("file_send_success");
  };

  const handleSend = async (e) => {
    e.preventDefault();
    if (!text.trim() && !pendingFile) return;
    setSending(true);
    if (pendingFile) {
      try {
        await sendPendingFile(pendingFile);
        setPendingFile(null);
        setText("");
        setError("");
      } catch (fileError) {
        recordDiagnostic("file_send_failed", { reason: fileError.message || "unknown" });
        setError(fileError.message || "Не удалось отправить файл");
      } finally {
        setSending(false);
        setFileUploadProgress(null);
      }
      return;
    }
    if (isMlsChat) {
      try {
        if (!user || !user.id) throw new Error("Нужно войти в аккаунт");
        const ctx = await getMlsClient(user.id);
        if (!ctx) throw new Error("MLS недоступен на этом устройстве");
        const sent = await sendChatMessage({
          client: ctx.client,
          mlsGroupId: chatMlsGroupId(chat),
          chatId,
          userId: user.id,
          deviceId: ctx.deviceId,
          text: text.trim(),
        });
        setMessages((prev) => (prev.some((x) => x.id === sent.id) ? prev : [...prev, { ...sent, displayText: sent.text }]));
        setText("");
        setMlsNotice("");
      } catch (err) {
        setError(err.message || "Не удалось отправить MLS-сообщение");
      } finally {
        setSending(false);
      }
      return;
    }
    let usedRatchet = false;
    let usedV3 = false;
    try {
      // Fail-closed: без E2E-конверта ничего не отправляем (plaintext запрещён).
      let envelope = null;
      if (user && user.id && chat) {
        const freshParticipants = await refreshParticipants();
        const freshKeys = await refreshKeys();
        if (!freshKeys) {
          setError("Не удалось загрузить реестр ключей. Проверьте соединение и повторите отправку.");
          return;
        }
        const plan = planEncryption(chat, user.id, freshKeys, freshParticipants);
        if (!plan.latest[String(user.id)]) {
          recordDiagnostic("send_blocked_own_key_missing");
          setError("Ключ шифрования этого устройства не зарегистрирован. Проверьте соединение и повторите загрузку чата.");
          return;
        }
        const missingParticipants = plan.participants.filter((participantId) =>
          !plan.latest[String(participantId)] || !plan.latest[String(participantId)].publicKey
        );
        if (missingParticipants.length) {
          recordDiagnostic("send_blocked_missing_keys", { count: missingParticipants.length });
          setError("У " + missingParticipants.length + " участника(ов) нет активного ключа шифрования. Попросите собеседника открыть приглашение в приложении.");
          return;
        }
        // Double Ratchet: только чат один-на-один на x25519-box и только при
        // включённом тумблере. Сбой ratchet не блокирует сообщение — оно
        // уходит обычным E2E-конвертом с честным уведомлением.
        let outgoingText = text.trim();
        const ratchetPeer = ratchetOn && plan.complete ? ratchetPeerFor(plan, user.id) : null;
        if (ratchetPeer) {
          try {
            outgoingText = await encryptRatchetPayload({
              chatId,
              myUserId: user.id,
              peer: ratchetPeer,
              text: outgoingText,
            });
            usedRatchet = true;
            recordDiagnostic("ratchet_encrypted", { remoteKeyId: ratchetPeer.remoteKeyId });
          } catch (ratchetError) {
            recordDiagnostic("ratchet_send_failed", { reason: ratchetError.message || "unknown" });
            setRatchetNotice("Double Ratchet недоступен: " + (ratchetError.message || "ошибка сессии") + ". Сообщение отправлено обычным E2E.");
          }
        }
        if (plan.complete && plan.alg === "olm-v1") {
          envelope = await encryptOlm(outgoingText, {
            chatId,
            myUserId: user.id,
            participants: plan.participants.map((uid) => ({
              userId: uid,
              keyId: plan.latest[uid].keyId,
              identityKey: plan.latest[uid].publicKey,
            })),
          });
        } else if (plan.complete) {
          // Бокс на КАЖДОЕ активное устройство участника, а не только на его
          // самый свежий ключ: иначе второе устройство не прочитает сообщение.
          const devices = [];
          for (const uid of plan.participants) {
            const active = (freshKeys || []).filter(
              (key) =>
                String(key.userId) === String(uid) &&
                (key.algorithm || "x25519-box") === "x25519-box" &&
                key.publicKey
            );
            const chosen = active.length ? active : [plan.latest[uid]];
            for (const key of chosen) {
              devices.push({
                userId: String(uid),
                keyId: key.keyId,
                publicKey: key.publicKey,
                signingPublicKey: key.signingPublicKey || null,
                pqPublicKey: key.pqPublicKey || null,
              });
            }
          }
          // v3 (подписанный конверт на каждое устройство) отправляется только
          // если КАЖДОЕ устройство всех участников публикует ключ подписи:
          // устройство без него v3 не прочитает. Откат на v1 тогда — решение по
          // опубликованным возможностям, а не тихая подмена режима.
          const v3Ready = devices.length > 0 && devices.every((d) => d.signingPublicKey);
          if (v3Ready) {
            const ctx = v3Ref.current || (await loadV3Context());
            if (ctx && ctx.identity) {
              envelope = buildDeviceBundle({
                chatId,
                sender: {
                  userId: String(user.id),
                  keyId: plan.latest[String(user.id)].keyId,
                  signingSecretKey: ctx.identity.signingSecretKey,
                },
                devices,
                plaintext: outgoingText,
                seq: nextV3Seq(chatId),
              });
              usedV3 = true;
              recordDiagnostic("v3_bundle_sent", { devices: devices.length });
            }
          }
          if (!envelope) {
            envelope = encryptForRecipients(
              outgoingText,
              devices.map((d) => ({ userId: d.userId, keyId: d.keyId, publicKey: d.publicKey }))
            );
          }
        }
      }
      if (!envelope) {
        recordDiagnostic("send_blocked_envelope_failed");
        setError("Не удалось сформировать E2E-конверт. Сообщение не отправлено.");
        return;
      }
      const body = { content: "", type: "text", envelope };
      const data = await api.post("/api/chats/" + chatId + "/messages", body);
      const raw = data.data || data;
      const message = user && user.id ? await decorateMessage(raw, user.id, keysRef.current, chatId, v3Ref.current) : raw;
      if (usedRatchet) {
        message.displayText = text.trim();
        message.ratchet = true;
      } else if (usedV3) {
        message.displayText = text.trim();
        message.e2eV3 = true;
      }
      scrollBottomRef.current = true;
      setMessages((prev) => (prev.some((x) => x.id === message.id) ? prev : [...prev, message]));
      setText("");
      recordDiagnostic("send_success");
      socketRef.current && socketRef.current.emit("typing", { chatId, isTyping: false });
    } catch (err) {
      recordDiagnostic("send_failed", { reason: err.message || "unknown" });
      setError(err.message);
    } finally {
      setSending(false);
    }
  };

  const handleTyping = () => {
    socketRef.current && socketRef.current.emit("typing", { chatId, isTyping: true });
  };

  const handleMarkRead = async () => {
    try {
      await api.post("/api/chats/" + chatId + "/read", {});
    } catch (err) {
      // ignore
    }
  };

  useEffect(() => { handleMarkRead(); }, [chatId]);

  useEffect(() => {
    if (call && remoteMediaRef.current && remoteStreamRef.current && remoteMediaRef.current.srcObject !== remoteStreamRef.current) {
      remoteMediaRef.current.srcObject = remoteStreamRef.current;
      const played = remoteMediaRef.current.play();
      if (played && typeof played.catch === "function") played.catch(() => {});
    }
  }, [call]);

  const focusRemoteVideo = (stream) => {
    if (!remoteMediaRef.current) return;
    remoteMediaRef.current.srcObject = stream;
    const played = remoteMediaRef.current.play();
    if (played && typeof played.catch === "function") played.catch(() => {});
  };

  const callHandlers = (targetCallId) => ({
    onState: (next, detail) => {
      if (next === "ended") {
        if (callSessionRef.current && callSessionRef.current.callId === targetCallId) {
          callSessionRef.current = null;
          clearRemoteMedia();
        }
        setCall((prev) => (prev && prev.callId === targetCallId ? null : prev));
        return;
      }
      let message = "";
      if (next === "failed") {
        message = detail === "CALL_E2EE_NOT_ACTIVE"
          ? "Медиа не защищено сквозным ключом — звонок остановлен."
          : "Не удалось установить защищённое соединение.";
      }
      setCall((prev) => (prev && prev.callId === targetCallId
        ? { ...prev, state: next, error: message || prev.error, ...(next === "connected" ? { transportOnly: detail === "transport" } : {}) }
        : prev));
    },
    onRemoteStream: (stream) => {
      remoteStreamRef.current = stream;
      focusRemoteVideo(stream);
    },
    onSas: (code) => setCall((prev) => (prev && prev.callId === targetCallId ? { ...prev, sas: code } : prev)),
    onError: (err) => {
      const message = err && err.code === "CALL_FRAME_AUTH_FAILED"
        ? "Кадр звонка не прошёл проверку целостности — звонок остановлен."
        : (err && err.message) || "Ошибка звонка.";
      setCall((prev) => (prev && prev.callId === targetCallId ? { ...prev, error: message } : prev));
    },
  });

  const startCall = async (withVideo) => {
    setCallNotice("");
    if (!detectE2eeSupport()) {
      setCallNotice("Браузер не поддерживает сквозное шифрование медиа (Encoded Transform). Звонок не начат, чтобы не передавать звук и видео без защиты.");
      traceEvent({ traceId: createTraceId("call"), component: "call", eventType: "call.failed", result: "error", errorCode: "CALL_E2EE_UNSUPPORTED" });
      return;
    }
    const socket = socketRef.current;
    if (!socket || !user || !user.id || !callPeerId) {
      setCallNotice("Звонок доступен только в личном чате один-на-один при активном соединении.");
      return;
    }
    if (callSessionRef.current) return;
    const randomId = globalThis.crypto && typeof globalThis.crypto.randomUUID === "function"
      ? globalThis.crypto.randomUUID().replace(/-/g, "").slice(0, 20)
      : Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
    const callId = "call_" + randomId;
    setCallMuted(false);
    setCallVideoOn(Boolean(withVideo));
    setCall({ callId, role: "caller", peerId: callPeerId, video: Boolean(withVideo), state: "calling", sas: "", error: "" });
    const session = createCallSession({
      socket,
      chatId,
      callId,
      myUserId: String(user.id),
      peerId: String(callPeerId),
      video: Boolean(withVideo),
      role: "caller",
      ...callHandlers(callId),
    });
    callSessionRef.current = session;
    try {
      await session.start();
    } catch (err) {
      setCall((prev) => (prev ? { ...prev, state: "failed", error: (err && err.message) || "Не удалось начать звонок." } : prev));
    }
  };

  const acceptCall = async () => {
    const invite = incomingCall;
    if (!invite) return;
    setIncomingCall(null);
    setCallNotice("");
    const socket = socketRef.current;
    if (!socket || !user || !user.id) {
      setCallNotice("Нет соединения с сервером — принять звонок нельзя.");
      return;
    }
    if (callSessionRef.current) return;
    const video = Boolean(invite.video);
    setCallMuted(false);
    setCallVideoOn(video);
    setCall({ callId: invite.callId, role: "callee", peerId: invite.from, video, state: "negotiating", sas: "", error: "" });
    const session = createCallSession({
      socket,
      chatId,
      callId: invite.callId,
      myUserId: String(user.id),
      peerId: String(invite.from),
      video,
      role: "callee",
      ...callHandlers(invite.callId),
    });
    callSessionRef.current = session;
    try {
      await session.acceptInvite({ sdp: invite.sdp, pub: invite.pub, video, e2ee: invite.e2ee });
    } catch (err) {
      setCall((prev) => (prev ? { ...prev, state: "failed", error: (err && err.message) || "Не удалось принять звонок." } : prev));
    }
  };

  const declineCall = () => {
    const invite = incomingCall;
    if (!invite) return;
    setIncomingCall(null);
    const socket = socketRef.current;
    if (socket) socket.emit("call:signal", { chatId, callId: invite.callId, to: invite.from, kind: "decline", payload: {} }, () => {});
  };

  const endCall = () => {
    const session = callSessionRef.current;
    if (session) session.hangup();
  };

  const closeCallPanel = () => {
    const session = callSessionRef.current;
    callSessionRef.current = null;
    if (session) session.close(false);
    clearRemoteMedia();
    setCall(null);
    setCallNotice("");
  };

  const toggleMute = () => {
    const session = callSessionRef.current;
    if (!session) return;
    const next = !callMuted;
    session.setMuted(next);
    setCallMuted(next);
  };

  const toggleCamera = () => {
    const session = callSessionRef.current;
    if (!session) return;
    const next = !callVideoOn;
    session.setVideoEnabled(next);
    setCallVideoOn(next);
  };

  const callStateLabel = (state, transportOnly = false) => {
    switch (state) {
      case "calling": return "Вызываем собеседника…";
      case "negotiating": return "Соединяем защищённый канал…";
      case "connected": return transportOnly
        ? "Защищено DTLS-SRTP — сверьте код с собеседником голосом"
        : "Соединение защищено сквозным ключом";
      case "reconnecting": return "Связь прервалась, восстанавливаем…";
      case "failed": return "Звонок остановлен";
      default: return "Подготовка звонка…";
    }
  };

  const groupCallStateLabel = (state) => {
    switch (state) {
      case "joining": return "Подключаемся к групповому звонку…";
      case "joined": return "Групповой звонок защищён сквозным ключом";
      case "failed": return "Групповой звонок остановлен";
      case "ended": return "Групповой звонок завершён";
      default: return "Подготовка группового звонка…";
    }
  };

  const groupCallErrorText = (code) => {
    switch (code) {
      case "GROUP_MEDIA_PERMISSION_DENIED": return "Нет доступа к микрофону — разрешите запись звука в браузере.";
      case "GROUP_MEDIA_UNSUPPORTED": return "Браузер не поддерживает защищённый групповой звук.";
      case "GROUP_MEDIA_CAPTURE_FAILED": return "Не удалось получить доступ к микрофону.";
      case "GROUP_FRAME_INVALID": return "Кадр звонка не прошёл проверку целостности и отклонён.";
      case "GROUP_KEY_UNWRAP_FAILED": return "Ключ участника не прошёл проверку — кадр отклонён.";
      case "GROUP_KEY_CHANGED": return "Ключ участника подменён — групповой звонок остановлен.";
      case "GROUP_MESH_UNSUPPORTED": return "Браузер не поддерживает прямое соединение с мобильными участниками.";
      case "GROUP_MESH_CONNECTION_FAILED": return "Прямое соединение с одним из мобильных участников прервалось.";
      default: return "Ошибка группового звонка: " + (code || "неизвестная");
    }
  };

  const stopGroupCall = () => {
    const active = groupCallRef.current;
    groupCallRef.current = null;
    if (active) {
      try { active.mesh.stop(); } catch (meshError) { /* ignore */ }
      try { active.media.stop(); } catch (stopError) { /* ignore */ }
      try { active.session.leave(); } catch (leaveError) { /* ignore */ }
      try { active.session.cleanup(); } catch (cleanupError) { /* ignore */ }
    }
    setGroupCall(null);
    setGroupCallMuted(false);
    setIncomingGroupCall(null);
  };

  const joinGroupCall = async (existingCallId) => {
    setGroupCallNotice("");
    const socket = socketRef.current;
    if (!socket || !user || !user.id) {
      setGroupCallNotice("Нет соединения с сервером — групповой звонок недоступен.");
      return;
    }
    if (groupCallRef.current) return;
    if (!isGroupMediaSupported()) {
      setGroupCallNotice("Браузер не поддерживает захват и воспроизведение защищённого группового звука.");
      traceEvent({ traceId: createTraceId("gcall"), component: "call", eventType: "call.group.media_unsupported", result: "error", errorCode: "GROUP_MEDIA_UNSUPPORTED" });
      return;
    }
    const randomId = globalThis.crypto && typeof globalThis.crypto.randomUUID === "function"
      ? globalThis.crypto.randomUUID().replace(/-/g, "").slice(0, 20)
      : Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
    const callId = existingCallId || "gcall_" + randomId;
    setIncomingGroupCall(null);
    setGroupCallMuted(false);
    setGroupCall({ callId, state: "joining", sas: "", epoch: 1, error: "", participants: [] });
    let media = null;
    let mesh = null;
    const updateGroupCall = (patch) => {
      setGroupCall((prev) => (prev && prev.callId === callId ? { ...prev, ...patch } : prev));
    };
    const session = createGroupCallSession({
      socket,
      chatId,
      callId,
      myUserId: String(user.id),
      onState: (next, detail) => {
        if (next === "failed") {
          updateGroupCall({ state: "failed", error: "Не удалось подключиться к групповому звонку: " + (detail || "ошибка") });
        } else {
          updateGroupCall({ state: next });
        }
      },
      onParticipants: (list) => {
        updateGroupCall({ participants: list });
        if (media) media.notifyParticipants();
        if (mesh) mesh.setParticipants(list);
      },
      onSas: (code, epoch) => {
        updateGroupCall({ sas: code, epoch });
        if (media) media.notifyEpoch(epoch);
      },
      onFrame: (frame) => {
        if (media) media.handleFrame(frame);
      },
      onRtc: (signal) => {
        if (mesh) mesh.handleRtc(signal);
      },
      onError: (code) => {
        updateGroupCall({ error: groupCallErrorText(code) });
      },
    });
    mesh = createGroupCallMesh({
      session,
      myUserId: String(user.id),
      onError: (code) => updateGroupCall({ error: groupCallErrorText(code) }),
    });
    media = createGroupCallMedia({
      session,
      onLocalStream: (stream) => {
        if (mesh) mesh.setLocalStream(stream);
      },
      onError: (code) => updateGroupCall({ error: groupCallErrorText(code) }),
    });
    groupCallRef.current = { callId, session, media, mesh };
    const joined = await session.join(false);
    if (!joined || !joined.ok) {
      if (groupCallRef.current && groupCallRef.current.callId === callId) {
        groupCallRef.current = null;
        mesh.stop();
        media.stop();
        try { session.cleanup(); } catch (cleanupError) { /* ignore */ }
      }
      updateGroupCall({ state: "failed", error: "Не удалось войти в групповой звонок." });
      return;
    }
    mesh.setParticipants(session.getParticipants());
    const started = await media.start();
    if (!started || !started.ok) {
      updateGroupCall({ error: groupCallErrorText(started && started.error) });
    }
  };

  const toggleGroupCallMute = () => {
    const active = groupCallRef.current;
    if (!active) return;
    const next = !groupCallMuted;
    active.media.setMuted(next);
    setGroupCallMuted(next);
  };

  const patientName = chat ? (cleanName((chat.patient && chat.patient.user && chat.patient.user.fullName) || chat.title) || "Пациент") : "Пациент";
  const settings = (chat && chat.settings) || {};
  const convenience = settings.convenienceTime || (chat && chat.convenienceTime);
  const visible = messages.slice(viewStart, viewStart + RENDER_CAP);
  const hiddenNewer = Math.max(0, messages.length - (viewStart + RENDER_CAP));

  const isDoctor = !!(user && user.role === "doctor");

  const isOwnMessage = (m) => {
    const senderRole = m.senderType || (m.sender && m.sender.role) || null;
    return !!(senderRole && user && senderRole === user.role);
  };

  const ownMessageStatus = (m) => {
    if (!isOwnMessage(m)) return null;
    if (m.localStatus) return statusLabel(m.localStatus);
    return statusLabel(messageStatuses[m.id]);
  };

  // Статусы спрашиваем пакетом по своим сообщениям, когда меняется видимый список.
  useEffect(() => {
    const ids = visible.filter((m) => isOwnMessage(m) && !m.localStatus).map((m) => m.id);
    if (!ids.length) return undefined;
    let cancelled = false;
    fetchMessageStatuses(api, chatId, ids)
      .then((map) => {
        if (!cancelled) setMessageStatuses((prev) => ({ ...prev, ...map }));
      })
      .catch((statusError) => {
        recordDiagnostic("message_status_failed", { reason: statusError.message || "unknown" });
      });
    return () => { cancelled = true; };
  }, [visible, chatId]);

  // Пометить гостя как нового пациента (metadata.guestKind).
  const markNewPatient = async () => {
    try {
      const meta = { ...((chat && chat.metadata) || {}), guestKind: "new", markedAt: new Date().toISOString() };
      await api.put("/api/chats/" + chatId, { metadata: meta });
      setChat({ ...chat, metadata: meta });
    } catch (err) {
      setError(err.message);
    }
  };

  // «Старый пациент»: выбрать прошлый чат и слить текущий в него
  // (одна общая история вместо цепочки гостевых чатов).
  const openMerge = async () => {
    setMergeOpen(true);
    setMergeError("");
    try {
      const data = await api.get("/api/chats?limit=50&status=active");
      setMergeList((data.data || []).filter((c) => c.id !== chatId));
    } catch (err) {
      setMergeError(err.message);
    }
  };

  const doMerge = async (targetId) => {
    setMergeBusy(true);
    setMergeError("");
    try {
      await api.post("/api/chats/" + targetId + "/merge", { sourceChatId: chatId });
      setMergeOpen(false);
      navigate("/chats/" + targetId);
    } catch (err) {
      setMergeError(err.message);
    } finally {
      setMergeBusy(false);
    }
  };

  // Разделители дней: время в пузыре не повторяет дату, её несёт строка дня.
  const dayKeyOf = (m) => {
    if (!m || !m.createdAt) return null;
    const d = new Date(m.createdAt);
    if (Number.isNaN(d.getTime())) return null;
    return d.getFullYear() * 372 + d.getMonth() * 31 + d.getDate();
  };
  const dayLabelOf = (m) => {
    const today = new Date();
    const todayKey = today.getFullYear() * 372 + today.getMonth() * 31 + today.getDate();
    const yesterday = new Date(today.getTime() - 86400000);
    const yesterdayKey = yesterday.getFullYear() * 372 + yesterday.getMonth() * 31 + yesterday.getDate();
    const key = dayKeyOf(m);
    if (key === todayKey) return "Сегодня";
    if (key === yesterdayKey) return "Вчера";
    return new Date(m.createdAt).toLocaleDateString("ru-RU", { day: "numeric", month: "long" });
  };
  const senderKeyOf = (m) => m.senderType || (m.sender && m.sender.role) || "unknown";
  const timeLabelOf = (m) =>
    m.createdAt ? new Date(m.createdAt).toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" }) : "";
  const attachmentNameOf = (m) => {
    const file = m.fileAttachment;
    if (file && typeof file === "object") return file.name || file.originalName || file.text || "Вложение";
    if (m.files && m.files.length) {
      return m.files[0].name || m.files[0].originalFilename || m.files[0].originalName || m.files[0].filename || "Вложение";
    }
    return "Вложение";
  };

  const handleAiSummary = async () => {
    setAiSummaryError("");
    if (!aiSummaryConsent) {
      setAiSummaryError("Подтвердите согласие на передачу текста переписки для выжимки");
      return;
    }
    const myRole = isDoctor ? "doctor" : "patient";
    const otherRole = isDoctor ? "patient" : "doctor";
    const payload = buildSummaryPayload({
      messages: messages.map((m) => {
        const key = senderKeyOf(m);
        const sender = key === myRole || (key !== otherRole && String(m.senderId || "") === String(user && user.id)) ? myRole : otherRole;
        return { sender, text: m.displayText || m.content || "" };
      }),
      chatId,
      locale: "ru",
      consent: true,
    });
    if (payload.messages.length === 0) {
      setAiSummaryError("В чате пока нет текстовых сообщений");
      return;
    }
    setAiSummaryBusy(true);
    setAiSummaryText("");
    try {
      const res = await aiClient.chatSummary(payload);
      setAiSummaryText((res && res.data && res.data.summary) || "");
    } catch (err) {
      setAiSummaryError(err.message || "Не удалось сформировать выжимку");
    } finally {
      setAiSummaryBusy(false);
    }
  };

  return (
    <div className="chat-layout">
      <div className="chat-window">
        <div className="chat-header">
          <div className="row chat-identity">
            <button className="btn btn-secondary btn-small chat-back" aria-label="Назад к чатам" onClick={() => navigate("/chats")}>
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M15 18l-6-6 6-6" /></svg>
            </button>
            <div className="chat-avatar" aria-hidden="true">{initialsOf(patientName)}</div>
            <div>
              <p className="eyebrow" style={{ marginBottom: 2 }}>ПЕРЕПИСКА · СКВОЗНОЕ ШИФРОВАНИЕ</p>
              <div style={{ fontWeight: 600 }}>{patientName}</div>
              <div className="muted">
                {threadState === "lost" && "Офлайн: сообщения ждут отправки"}
                {threadState === "connecting" && "Устанавливаем соединение…"}
                {threadState === "ok" && "Соединение восстановлено"}
                {threadState === "idle" && (convenience ? "Отвечает: " + convenience : "Чат с пациентом")}
              </div>
            </div>
            {threadState !== "idle" && (
              <ThreadMark size={22} state={threadState} label="" className="chat-thread-state" />
            )}
          </div>
          <div className="row chat-actions" role="toolbar" aria-label="Действия с пациентом">
            {callPeerId && !call && !incomingCall && (
              <>
                <button
                  type="button"
                  className="btn btn-secondary btn-small call-start-btn"
                  onClick={() => startCall(false)}
                  title="Аудиозвонок со сквозным шифрованием"
                >
                  Аудиозвонок
                </button>
                <button
                  type="button"
                  className="btn btn-secondary btn-small call-start-btn"
                  onClick={() => startCall(true)}
                  title="Видеозвонок со сквозным шифрованием"
                >
                  Видеозвонок
                </button>
              </>
            )}
            {isGroupChat && !groupCall && !call && !incomingCall && !incomingGroupCall && (
              <button
                type="button"
                className="btn btn-secondary btn-small call-start-btn"
                onClick={() => joinGroupCall(null)}
                title="Групповой аудиозвонок со сквозным шифрованием"
              >
                Групповой звонок
              </button>
            )}
            {isDoctor && (
              <>
                <button
                  className="btn btn-secondary btn-small"
                  style={{ opacity: 0.8 }}
                  onClick={markNewPatient}
                  title="Пометить: новый пациент"
                >
                  Новый пациент
                </button>
                <button
                  className="btn btn-secondary btn-small"
                  style={{ opacity: 0.8 }}
                  onClick={openMerge}
                  title="Слить историю с предыдущим чатом пациента"
                >
                  Старый пациент
                </button>
              </>
            )}
            <button
              type="button"
              className="btn btn-secondary btn-small"
              onClick={() => setAiSummaryOpen((open) => !open)}
              aria-expanded={aiSummaryOpen}
              title="Структурированная выжимка переписки (ИИ, с вашего согласия)"
            >
              ИИ-выжимка
            </button>
            <Link to={"/files?chatId=" + chatId} className="btn btn-secondary btn-small">Файлы пациента</Link>
            <button className="btn btn-ghost btn-small" onClick={copyDiagnostics}>Скопировать диагностику</button>
          </div>
        </div>

        {error && <div className="alert alert-error" style={{ margin: 12 }}>{error}</div>}
        {keyRegistrationError && (
          <div className="alert alert-error" style={{ margin: 12 }}>
            Не удалось зарегистрировать ключ этого устройства: {keyRegistrationError}
            <button className="btn btn-secondary btn-small" style={{ marginLeft: 10 }} onClick={retryKeyRegistration}>
              Повторить
            </button>
          </div>
        )}
        {keyFetchError && <div className="alert alert-warning" style={{ margin: 12 }}>Не удалось обновить реестр ключей: {keyFetchError}</div>}
        {participantError && <div className="alert alert-warning" style={{ margin: 12 }}>{participantError}</div>}
        {isMlsChat && (mlsStatus === "syncing" || mlsStatus === "needs_invite" || mlsStatus === "error" || mlsNotice) && (
          <div className={"alert " + (mlsStatus === "error" ? "alert-error" : "alert-warning")} role="status" style={{ margin: 12 }}>
            {mlsStatus === "syncing" ? "Синхронизация MLS-группы…" : mlsNotice}
          </div>
        )}
        {diagnosticCopyStatus && <div className="muted" style={{ margin: "0 12px" }}>{diagnosticCopyStatus}</div>}

        {isDoctor && mergeOpen && (
          <div className="card" style={{ margin: 12 }}>
            <h4 style={{ marginTop: 0 }}>Слить с предыдущим чатом пациента</h4>
            <p className="muted" style={{ fontSize: 13 }}>
              Сообщения и файлы из текущего чата будут перенесены в выбранный
              чат, текущий чат закроется. Выберите прошлый чат этого пациента.
            </p>
            {mergeError && <div className="alert alert-error">{mergeError}</div>}
            <div style={{ maxHeight: 240, overflowY: "auto" }}>
              {mergeList.length === 0 && <div className="muted">Других активных чатов нет</div>}
              {mergeList.map((c) => (
                <button
                  key={c.id}
                  className="btn btn-secondary btn-small"
                  style={{ display: "block", width: "100%", textAlign: "left", marginBottom: 6 }}
                  disabled={mergeBusy}
                  onClick={() => doMerge(c.id)}
                >
                  {(c.title || "Чат") + (c.lastMessageAt ? " · " + new Date(c.lastMessageAt).toLocaleString("ru-RU") : "")}
                </button>
              ))}
            </div>
            <button className="btn" onClick={() => setMergeOpen(false)}>Отмена</button>
          </div>
        )}

        {chat && (
          <div className="convenience-note" style={{ alignSelf: "center", margin: "10px 18px" }}>
            {chatE2e
              ? "E2E: сообщения этого чата шифруются на устройстве"
              : keyRegistrationError
                ? "Ключ этого устройства не зарегистрирован — отправка заблокирована"
                : keyFetchError
                  ? "Не удалось загрузить реестр ключей — отправка заблокирована"
                  : participantError
                    ? "Не удалось определить участников чата — отправка заблокирована"
                    : "У одного из участников нет активного ключа — отправка заблокирована"}
          </div>
        )}

        {ratchetPeer && (
          <label className="convenience-note" style={{ alignSelf: "center", margin: "4px 18px", cursor: "pointer" }}>
            <input
              type="checkbox"
              checked={ratchetOn}
              onChange={(e) => {
                setRatchetOnState(e.target.checked);
                setRatchetEnabled(chatId, e.target.checked);
                setRatchetNotice("");
              }}
              style={{ marginRight: 8, verticalAlign: "middle" }}
            />
            Double Ratchet для новых сообщений (совместимо с desktop, iOS и Android)
          </label>
        )}

        {ratchetNotice && (
          <div className="convenience-note" style={{ alignSelf: "center", margin: "4px 18px", color: "var(--warning)" }}>
            {ratchetNotice}
          </div>
        )}

        {convenience && (
          <div className="convenience-note" style={{ alignSelf: "center", margin: "10px 18px" }}>
            Удобное время для ответов врача: {convenience}
          </div>
        )}

        {callNotice && (
          <div className="alert alert-error call-notice" role="alert">
            <span>{callNotice}</span>
            <button type="button" className="btn btn-ghost btn-small" onClick={() => setCallNotice("")}>Понятно</button>
          </div>
        )}
        {groupCallNotice && (
          <div className="alert alert-error call-notice" role="alert">
            <span>{groupCallNotice}</span>
            <button type="button" className="btn btn-ghost btn-small" onClick={() => setGroupCallNotice("")}>Понятно</button>
          </div>
        )}
        {incomingGroupCall && !groupCall && (
          <div className="call-incoming" role="dialog" aria-modal="false" aria-label="Входящий групповой звонок">
            <div className="call-incoming-text">
              <strong>Идёт групповой звонок</strong>
              <span>Участник чата начал групповой аудиозвонок. Звук шифруется сквозным ключом на каждом устройстве.</span>
            </div>
            <div className="call-controls">
              <button type="button" className="btn btn-primary btn-small" onClick={() => joinGroupCall(incomingGroupCall.callId)}>Присоединиться</button>
              <button type="button" className="btn btn-secondary btn-small" onClick={() => setIncomingGroupCall(null)}>Скрыть</button>
            </div>
          </div>
        )}
        {groupCall && (
          <section className="call-panel" aria-label="Групповой звонок">
            <div className="call-info">
              <div className="call-status" data-state={groupCall.state} role="status" aria-live="polite">
                {groupCallStateLabel(groupCall.state)}
              </div>
              {groupCall.error && <div className="alert alert-error call-error" role="alert">{groupCall.error}</div>}
              <div className="call-participants" aria-label="Участники звонка">
                <span className="call-sas-label">В звонке: {groupCall.participants.length}</span>
                <ul className="call-participant-list">
                  {groupCall.participants.map((participant) => (
                    <li key={String(participant.userId)}>
                      {participant.self
                        ? "Вы"
                        : (participantNames[String(participant.userId)] || "Участник " + String(participant.userId).slice(0, 8))}
                    </li>
                  ))}
                </ul>
              </div>
              {groupCall.sas && (
                <div className="call-sas">
                  <span className="call-sas-label">Код сверки группы — произнесите его вслух, участники должны увидеть тот же код</span>
                  <output className="call-sas-code" aria-label={"Код сверки группы " + groupCall.sas}>{groupCall.sas}</output>
                </div>
              )}
              <div className="call-controls">
                {groupCall.state !== "failed" && (
                  <>
                    <button
                      type="button"
                      className="btn btn-secondary btn-small"
                      onClick={toggleGroupCallMute}
                      aria-pressed={groupCallMuted}
                    >
                      {groupCallMuted ? "Включить микрофон" : "Выключить микрофон"}
                    </button>
                    <button type="button" className="btn btn-primary btn-small call-end-btn" onClick={stopGroupCall}>
                      Выйти
                    </button>
                  </>
                )}
                {groupCall.state === "failed" && (
                  <button type="button" className="btn btn-secondary btn-small" onClick={stopGroupCall}>
                    Закрыть
                  </button>
                )}
              </div>
            </div>
          </section>
        )}
        {incomingCall && (
          <div className="call-incoming" role="dialog" aria-modal="false" aria-label="Входящий звонок">
            <div className="call-incoming-text">
              <strong>Входящий {incomingCall.video ? "видеозвонок" : "аудиозвонок"}</strong>
              <span>Собеседник звонит в этот чат. Звук и видео шифруются сквозным ключом.</span>
            </div>
            <div className="call-controls">
              <button type="button" className="btn btn-primary btn-small" onClick={acceptCall}>Принять</button>
              <button type="button" className="btn btn-secondary btn-small" onClick={declineCall}>Отклонить</button>
            </div>
          </div>
        )}
        {call && (
          <section className="call-panel" aria-label="Звонок">
            <div className="call-stage">
              {call.video ? (
                <video
                  ref={remoteMediaRef}
                  className="call-video"
                  autoPlay
                  playsInline
                  aria-label="Видео собеседника"
                />
              ) : (
                <div className="call-audio-stage" aria-hidden="true">
                  <span className="call-audio-dot" />
                  <span>{patientName}</span>
                </div>
              )}
              {!call.video && <audio ref={remoteMediaRef} autoPlay />}
            </div>
            <div className="call-info">
              <div className="call-status" data-state={call.state} role="status" aria-live="polite">
                {callStateLabel(call.state, Boolean(call.transportOnly))}
              </div>
              {call.error && <div className="alert alert-error call-error" role="alert">{call.error}</div>}
              {call.sas && (
                <div className="call-sas">
                  <span className="call-sas-label">Код сверки — произнесите его собеседнику голосом</span>
                  <output className="call-sas-code" aria-label={"Код сверки " + call.sas}>{call.sas}</output>
                </div>
              )}
              <div className="call-controls">
                {call.state !== "failed" && (
                  <>
                    <button
                      type="button"
                      className="btn btn-secondary btn-small"
                      onClick={toggleMute}
                      aria-pressed={callMuted}
                    >
                      {callMuted ? "Включить микрофон" : "Выключить микрофон"}
                    </button>
                    {call.video && (
                      <button
                        type="button"
                        className="btn btn-secondary btn-small"
                        onClick={toggleCamera}
                        aria-pressed={!callVideoOn}
                      >
                        {callVideoOn ? "Выключить камеру" : "Включить камеру"}
                      </button>
                    )}
                    <button type="button" className="btn btn-primary btn-small call-end-btn" onClick={endCall}>
                      Завершить
                    </button>
                  </>
                )}
                {call.state === "failed" && (
                  <button type="button" className="btn btn-secondary btn-small" onClick={closeCallPanel}>
                    Закрыть
                  </button>
                )}
              </div>
            </div>
          </section>
        )}
        {aiSummaryOpen && (
          <section className="card" style={{ margin: "12px" }} aria-label="ИИ-выжимка переписки">
            <div className="row" style={{ justifyContent: "space-between" }}>
              <strong>ИИ-выжимка переписки</strong>
              <button type="button" className="btn btn-ghost btn-small" onClick={() => setAiSummaryOpen(false)}>
                Закрыть
              </button>
            </div>
            <p className="muted" style={{ fontSize: 13, margin: "6px 0" }}>
              Текст переписки уйдёт на сервер для локальной модели суммаризации. Сервер
              хранит только хеши, не сохраняет текст в трассах и формирует выжимку по
              разделам: жалобы, хронология, препараты, вопросы и следующие шаги.
            </p>
            <label className="row" style={{ gap: 8, marginBottom: 8 }}>
              <input
                type="checkbox"
                checked={aiSummaryConsent}
                onChange={(e) => setAiSummaryConsent(e.target.checked)}
              />
              <span>Согласен передать текст переписки для формирования выжимки</span>
            </label>
            <button
              type="button"
              className="btn btn-primary btn-small"
              onClick={handleAiSummary}
              disabled={aiSummaryBusy}
            >
              {aiSummaryBusy ? "Формируем выжимку…" : "Сформировать выжимку"}
            </button>
            {aiSummaryError && (
              <div className="alert alert-error" role="alert" style={{ marginTop: 8 }}>{aiSummaryError}</div>
            )}
            {aiSummaryText && (
              <div className="card" style={{ marginTop: 8 }}>
                <p style={{ whiteSpace: "pre-wrap", margin: 0 }}>{aiSummaryText}</p>
              </div>
            )}
          </section>
        )}
        <div className="chat-messages" ref={containerRef}>
          {(viewStart > 0 || remainingOlder > 0) && (
            <div style={{ textAlign: "center", padding: "8px 0" }}>
              <button className="btn btn-secondary btn-small" onClick={showOlder} disabled={loadingOlder}>
                {loadingOlder ? "Загрузка..." : "Показать более старые" + (remainingOlder > 0 ? " (на сервере ещё " + remainingOlder + ")" : "")}
              </button>
            </div>
          )}
          {visible.length === 0 && messages.length === 0 && (
            <div className="chat-empty">
              <ThreadMark size={76} strands={5} label="" />
              <p className="chat-empty-title">Здесь начнётся разговор</p>
              <p className="chat-empty-text">
                Первое сообщение уйдёт зашифрованным: ключи остаются на устройствах участников, на сервере лежит только конверт.
              </p>
            </div>
          )}
          {visible.map((m, index) => {
            const previous = visible[index - 1];
            const own = m.transport === "mls"
              ? String(m.senderUserId) === String(user && user.id)
              : m.senderType === "doctor" || !!(m.sender && m.sender.role === "doctor");
            const dayKey = dayKeyOf(m);
            const newDay = dayKey !== null && dayKeyOf(previous) !== dayKey;
            const grouped = !newDay && !!previous && senderKeyOf(previous) === senderKeyOf(m);
            const body = m.displayText !== undefined ? m.displayText : m.content;
            const status = ownMessageStatus(m);
            const hasFile = !!(m.fileAttachment || (m.files && m.files.length > 0));
            return (
              <React.Fragment key={m.id}>
                {newDay && (
                  <p className="chat-day" role="separator" aria-label={dayLabelOf(m)}>
                    <span>{dayLabelOf(m)}</span>
                  </p>
                )}
                <div className={"message " + (own ? "message-own" : "message-other") + (grouped ? " message-grouped" : "")}>
                  {!own && !grouped && (
                    <span className="chat-avatar message-avatar" aria-hidden="true">
                      {initialsOf(patientName)}
                    </span>
                  )}
                  <div className="message-body">
                    {highlightedIds.has(m.id) ? (
                      <div className="trigger-highlight" aria-label="Подсветка триггеров">
                        {highlightTriggers(body).map((segment, segmentIndex) =>
                          segment.category ? (
                            <mark key={segmentIndex} className={"trigger trigger-" + segment.category} title={TRIGGER_CATEGORIES[segment.category].label}>
                              {segment.text}
                            </mark>
                          ) : (
                            <span key={segmentIndex}>{segment.text}</span>
                          )
                        )}
                      </div>
                    ) : (
                      <p className="message-text">{body}</p>
                    )}
                    {hasFile && (
                      <button
                        type="button"
                        className="message-file"
                        onClick={() => handleDownloadFile(m)}
                        disabled={downloadingFileId === m.id}
                        title="Файл расшифровывается на этом устройстве"
                      >
                        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                          <path d="M14 3.5H7.5v17h9V6.5L14 3.5Zm0 0V6.5h2.5M10 13h4M10 16.5h4" />
                        </svg>
                        <span>{downloadingFileId === m.id ? "Расшифровываю…" : attachmentNameOf(m)}</span>
                      </button>
                    )}
                    <div className="message-foot">
                      <time dateTime={m.createdAt || undefined}>{timeLabelOf(m)}</time>
                      {(m.isPaid || m.paymentStatus === "paid") && <span className="message-tag">оплачено</span>}
                      {m.e2e && <span className="message-tag">защищено</span>}
                      {status && (
                        <span className={"msg-status " + statusTone(status)} aria-live="polite">
                          <span className="dot" aria-hidden="true" />
                          {status}
                        </span>
                      )}
                    </div>
                    <div className="message-actions">
                      {hasFile && (
                        <button
                          type="button"
                          className="message-action"
                          onClick={() => handleDownloadFile(m)}
                          disabled={downloadingFileId === m.id}
                        >
                          Скачать файл
                        </button>
                      )}
                      {canDeleteEverywhere(m) && (
                        <button
                          type="button"
                          className="message-action"
                          onClick={() => handleDeleteEverywhere(m)}
                          disabled={deletingEverywhereId === m.id}
                        >
                          {deletingEverywhereId === m.id ? "Удаляю…" : "Удалить у обоих"}
                        </button>
                      )}
                      <button
                        type="button"
                        className="message-action"
                        onClick={() => toggleHighlight(m.id)}
                        aria-pressed={highlightedIds.has(m.id)}
                        title="Локально, без отправки текста на сервер"
                      >
                        {highlightedIds.has(m.id) ? "Убрать подсветку" : "Подсветить триггеры"}
                      </button>
                    </div>
                  </div>
                </div>
              </React.Fragment>
            );
          })}
          {hiddenNewer > 0 && (
            <div style={{ textAlign: "center", padding: "8px 0" }}>
              <button className="btn btn-secondary btn-small" onClick={toLatest}>
                К последним сообщениям ({hiddenNewer})
              </button>
            </div>
          )}
          <div ref={bottomRef} />
        </div>

        <form className="chat-input" onSubmit={handleSend}>
          {pendingFile && (
            <div className="chat-file-chip" role="status">
              <span className="chat-file-chip-name">
                {pendingFile.name} · {Math.max(1, Math.round(pendingFile.size / 1024))} КБ
              </span>
              {fileUploadProgress !== null && <span className="chat-file-chip-progress">{fileUploadProgress}%</span>}
              <button
                type="button"
                className="btn btn-secondary btn-small"
                onClick={() => setPendingFile(null)}
                disabled={sending}
              >
                Убрать
              </button>
            </div>
          )}
          <div className="chat-input-field">
            <label className="chat-input-label" htmlFor="chat-message-input">Напишите сообщение</label>
            <textarea
              id="chat-message-input"
              rows={2}
              placeholder="Напишите сообщение…"
              aria-label="Сообщение"
              value={text}
              onChange={(e) => setText(e.target.value)}
              onKeyDown={handleTyping}
            />
          </div>
          <div className="chat-attach">
            <input
              ref={fileInputRef}
              className="chat-file-input"
              type="file"
              onChange={handleFilePick}
              tabIndex={-1}
              aria-hidden="true"
            />
            <button
              type="button"
              className="btn btn-secondary chat-attach-btn"
              onClick={() => fileInputRef.current && fileInputRef.current.click()}
              disabled={sending || isMlsChat}
              title={isMlsChat ? "Файлы в MLS-чатах пока недоступны" : "Прикрепить зашифрованный файл"}
            >
              Файл
            </button>
          </div>
          <div className="chat-send">
            <span className="chat-hint">
              {pendingFile
                ? (fileUploadProgress !== null ? "Шифруем и отправляем…" : "Файл шифруется на устройстве")
                : (text.trim() ? text.trim().length + " симв." : "Сквозное шифрование")}
            </span>
            <button
              className="btn btn-primary chat-send-btn"
              type="submit"
              disabled={sending || (!text.trim() && !pendingFile)}
            >
              {sending ? "Отправляем…" : "Отправить"}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};

export default ChatPage;