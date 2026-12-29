/**
 * MedChat Mobile App - useChat Hook
 * Server-first chat state and actions for patient and doctor.
 *
 * All data comes from the MedChat v2 REST API; Socket.IO is used only for
 * real-time updates (newMessage, userTyping) and degrades gracefully to
 * REST-only mode when the socket is unavailable.
 *
 * E2E ENCRYPTION
 * When every participant of the chat (including us) has a registered public
 * key, outgoing text is encrypted on-device into an 'envelope' (see
 * e2eCryptoService) and the server receives only ciphertext. Incoming
 * envelopes are decrypted locally. File and voice payloads are E2E-encrypted
 * with a random symmetric key (secretbox); the key rides inside the same
 * envelope as the message text, and only ciphertext is uploaded.
 * If ANY participant has no compatible active key, sending is blocked
 * (fail-closed). There is no plaintext fallback for new messages.
 */

import { useState, useEffect, useCallback, useRef } from 'react';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { getSecret } from '../services/secureStorage';
import { chatService } from '../services/chatService';
import config, { API_BASE_URL } from '../config/config';
import { getMlsService, getMlsDeviceId } from '../services/mlsRuntime';
import { createMlsRequest } from '../services/mlsService';
import mlsChatLib from '../services/mlsChat';
import {
  ensureRegisteredKey,
  getChatKeys,
  decryptAnyEnvelope,
  decryptEnvelope,
  ensureOlmRegistered,
  getChatKeysAll,
  planChatEncryption,
  encryptWithPlan,
  getEnvelope,
  allParticipantsHaveKeys,
  base64ToBytes,
  bytesToBase64,
  buildFileMessageContent,
  parseFileMessageContent,
  wrapFileKeyForDevices,
  getLocalKeyPair,
  ensureV3Identity,
} from '../services/e2eCryptoService';
import { FileKey } from '../../modules/medcore-crypto/src/fileCrypto.mjs';
import { uploadMcf2File } from '../services/mcf2Transport';
import { ensureMlsRegistered } from '../services/mlsRuntime';
import { apiRequest } from '../services/apiRequest';
import { database } from '../services/database';
import { saveThenAck, deviceKeyForEnvelope } from '../services/relayAck';
import { ensureDeliveredFile } from '../services/incomingFiles';
import {
  syncPendingDeletions,
  requestDeleteEverywhere,
} from '../services/deletionCommands';
import { fetchMessageStatuses } from '../services/messageStatus';
import * as FileSystem from 'expo-file-system/legacy';
import { logDiagnostic } from '../services/diagnosticsLogger';
import { createTraceId, traceEvent } from '../services/trace';

const E2E_KEY_ERROR = 'У собеседника нет ключа шифрования, сообщение не отправлено';

const getToken = async () => (await getSecret('authToken')) || null;

const getUser = async () => {
  try {
    const raw = await AsyncStorage.getItem('userData');
    return raw ? JSON.parse(raw) : null;
  } catch (e) {
    return null;
  }
};

const fullName = (u) => (u ? [u.firstName, u.lastName].filter(Boolean).join(' ') : '');

const fileUrl = (f) => (f && f.id ? `${API_BASE_URL}/api/files/${f.id}/download` : null);

const mapFile = (f) => ({
  id: f.id,
  name: f.originalFilename || f.filename || 'Файл',
  size: f.size || 0,
  type: f.mimeType || f.fileType || '',
  mimeType: f.mimeType || '',
  url: fileUrl(f),
  createdAt: f.createdAt,
});

/**
 * Map a server message to the shape ChatScreen renders:
 * { id, content, sender: 'patient'|'doctor'|'system', createdAt, status, file }
 */
const mapMessage = (msg, myUser) => {
  if (!msg) return null;

  const myId = myUser && myUser.id;
  const myRole = (myUser && myUser.role) || 'patient';

  let sender;
  if (msg.type === 'system') {
    sender = 'system';
  } else if (myId && msg.senderId === myId) {
    sender = myRole === 'doctor' ? 'doctor' : 'patient';
  } else {
    sender = myRole === 'doctor' ? 'patient' : 'doctor';
  }

  let file = null;
  if (Array.isArray(msg.files) && msg.files.length > 0) {
    file = mapFile(msg.files[0]);
  } else if (Array.isArray(msg.attachments) && msg.attachments.length > 0 && typeof msg.attachments[0] === 'object') {
    file = mapFile(msg.attachments[0]);
  }

  return {
    id: msg.id,
    chatId: msg.chatId,
    content: msg.content || '',
    sender,
    createdAt: msg.createdAt || new Date().toISOString(),
    status: msg.status || 'delivered',
    isPaid: !!msg.isPaid,
    isFree: msg.isFree !== false,
    isEncrypted: !!(msg.metadata && msg.metadata.e2e),
    file,
  };
};

/**
 * Async wrapper around mapMessage that also decrypts E2E envelopes with the
 * local private key. Messages we cannot decrypt (sent from a device whose
 * key we do not own) render as a placeholder instead of breaking the list.
 */
const mapMessageWithE2E = async (msg, myUser) => {
  const mapped = mapMessage(msg, myUser);
  if (!mapped) return null;

  const envelope = getEnvelope(msg);
  if (!envelope) return mapped;

  const myId = myUser && myUser.id;
  const plain = myId ? await decryptAnyEnvelope(envelope, msg, myId) : null;
  if (plain) {
    // E2E file messages carry a JSON payload { mc: 2, t: <name>, k: <key> }
    // inside the box instead of plain text (hybrid encryption) - unwrap it.
    const fileMsg = parseFileMessageContent(plain);
    if (fileMsg) {
      mapped.content = fileMsg.text || 'Файл';
      mapped.fileKey = fileMsg.fileKey; // legacy single-secretbox file key
      mapped.mcf2Key = fileMsg.mcf2Key || null; // MCF2 chunked upload key material
      // Original MIME type from the encrypted box (the wire file is
      // always application/octet-stream): voice bubbles keep working.
      mapped.fileMimeType = fileMsg.mimeType || null;
    } else {
      mapped.content = plain;
    }
  } else {
    mapped.content = '🔒 Зашифрованное сообщение';
  }
  // Открытый текст получен, значит конверт проверен: только такую копию можно
  // записать на диск и подтвердить релею.
  mapped.verified = !!plain;
  return mapped;
};

/**
 * Map a server chat row to the shape ChatListScreen renders
 */
const mapChatListItem = (c, myUser) => {
  const isDoctor = myUser && myUser.role === 'doctor';
  // E2E messages keep no plaintext preview on the server (lastMessageText is
  // empty by design). If a chat HAS a last message but no preview text, it is
  // almost certainly an encrypted message - show a lock instead.
  const lastText = c.lastMessageText || (c.lastMessageId ? '🔒 Зашифрованное сообщение' : '');
  return {
    id: c.id,
    chatId: c.chatId,
    title: c.title || '',
    doctorName: c.doctor && c.doctor.user ? fullName(c.doctor.user) : '',
    doctorId: c.doctorId,
    clinicName: (c.clinic && c.clinic.name) || '',
    specialtyName: (c.doctor && (c.doctor.category || c.doctor.specialtyName)) || '',
    patientLogin: (c.patient && (c.patient.patientNumber || (c.patient.user && fullName(c.patient.user)))) || '',
    patientId: c.patientId,
    // Конверт последнего сообщения: сервер отдаёт его намеренно, чтобы клиент
    // мог показать текст в списке, не раскрывая его серверу.
    lastMessageEnvelope: (c.lastMessage && c.lastMessage.metadata && c.lastMessage.metadata.e2e) || null,
    lastMessage: { content: lastText },
    unreadCount: isDoctor ? (c.unreadCountDoctor || 0) : (c.unreadCountPatient || 0),
    updatedAt: c.lastMessageAt || c.updatedAt,
  };
};

/**
 * Превью последнего сообщения расшифровываем локальным ключом устройства
 * (сервер хранит только конверт). Не вышло — остаётся честная плашка.
 */
const decryptChatPreviews = async (items, myUserId) => {
  if (!myUserId) return items.map(({ lastMessageEnvelope, ...rest }) => rest);
  return Promise.all(items.map(async ({ lastMessageEnvelope, ...item }) => {
    if (!lastMessageEnvelope) return item;
    try {
      const plain = await decryptEnvelope(lastMessageEnvelope, myUserId);
      if (plain == null) return item;
      const fileMsg = parseFileMessageContent(plain);
      return { ...item, lastMessage: { content: fileMsg ? (fileMsg.text || 'Файл') : plain } };
    } catch (e) {
      return item;
    }
  }));
};

/**
 * Custom hook for chat functionality
 * @param {string} chatId - Current chat ID (UUID)
 */
export const useChat = (chatId) => {
  const [messages, setMessages] = useState([]);
  const [messageStatuses, setMessageStatuses] = useState({});
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState(null);
  const [hasMore, setHasMore] = useState(false);
  const [isSending, setIsSending] = useState(false);
  const [convenientTime, setConvenientTime] = useState(config.DEFAULT_CONVENIENT_TIME);
  const [doctorInfo, setDoctorInfo] = useState(null);
  const [patientInfo, setPatientInfo] = useState(null);
  const [isGroupChat, setIsGroupChat] = useState(false);
  const [unreadCount, setUnreadCount] = useState(0);
  const [files, setFiles] = useState([]);
  const [isTyping, setIsTyping] = useState(false);
  const [mlsStatus, setMlsStatus] = useState(null);
  const [mlsNotice, setMlsNotice] = useState('');
  const [mlsChat, setMlsChat] = useState(null);
  const [currentUser, setCurrentUser] = useState(null);
  const mlsChatRef = useRef(null);

  const messagesEndRef = useRef(null);
  const pageRef = useRef(1);
  const typingTimeoutRef = useRef(null);
  const myUserRef = useRef(null);
  const e2eRegisteredRef = useRef(false);
  const e2eRegistrationPromiseRef = useRef(null);

  // Resolve the current user from storage once
  useEffect(() => {
    let cancelled = false;
    getUser().then((u) => {
      if (!cancelled) {
        myUserRef.current = u;
        setCurrentUser(u);
      }
    });
    return () => { cancelled = true; };
  }, []);

  // ---- E2E: register this device's PUBLIC key once per session (idempotent) ----
  useEffect(() => {
    let cancelled = false;
    const registration = (async () => {
      const u = await getUser();
      const token = await getToken();
      if (cancelled || !u || !u.id || !token) {
        throw new Error('Не удалось подготовить ключ шифрования: нет активной сессии пользователя.');
      }
      logDiagnostic('e2e.key_registration.started', { userRole: u.role || 'unknown', phase: 'mobile' });
      try {
        await ensureRegisteredKey(token, u.id, 'mobile');
        logDiagnostic('e2e.key_registration.accepted', { userRole: u.role || 'unknown', phase: 'server' });
        // olm-v1: только при включённом флаге и нативном модуле, иначе no-op
        await ensureOlmRegistered(u.id);
        // MLS (OpenMLS): публикация KeyPackage один раз на устройство
        await ensureMlsRegistered(u.id, token);
        if (!cancelled) e2eRegisteredRef.current = true;
        return true;
      } catch (registrationError) {
        logDiagnostic('e2e.key_registration.failed', {
          userRole: u.role || 'unknown',
          reason: registrationError && registrationError.message ? registrationError.message : 'unknown',
        });
        throw registrationError;
      }
    })();
    e2eRegistrationPromiseRef.current = registration;
    // Keep the rejection for the send path; avoid an unhandled rejection here.
    registration.catch(() => {});
    return () => { cancelled = true; };
  }, []);

  // ---- REST helper ----
  const apiFetch = useCallback(async (path, options = {}) => {
    const token = await getToken();
    const headers = { ...(options.headers || {}) };
    if (token) headers.Authorization = 'Bearer ' + token;
    if (options.body && !(options.body instanceof FormData)) {
      headers['Content-Type'] = 'application/json';
    }
    const startedAt = Date.now();
    const method = String(options.method || 'GET').toUpperCase();
    try {
      const response = await fetch(API_BASE_URL + path, { ...options, headers });
      let data = null;
      try {
        data = await response.json();
      } catch (e) {
        data = null;
      }
      logDiagnostic('api.response', {
        method,
        path,
        status: response.status,
        durationMs: Date.now() - startedAt,
      });
      return { ok: response.ok, status: response.status, data };
    } catch (networkError) {
      logDiagnostic('api.network_error', {
        method,
        path,
        durationMs: Date.now() - startedAt,
        reason: networkError && networkError.message ? networkError.message : 'network error',
      });
      throw networkError;
    }
  }, []);

  const errText = (result, fallback) =>
    (result.data && (result.data.error || result.data.message)) || fallback;

  // ---- «Удалить у обоих»: транспорт и ключ этого устройства ----
  // Запросы к серверу идут через apiFetch (он логирует статусы); удаление из
  // SQLite — отдельная операция, чтобы порядок «сначала локально, потом ack»
  // оставался явным.
  const deletionRequest = useCallback(async (path, body) => {
    const result = await apiFetch(path, { method: 'POST', body: JSON.stringify(body || {}) });
    if (!result.ok) {
      throw new Error(errText(result, 'Не удалось выполнить команду удаления'));
    }
    return result.data;
  }, [apiFetch]);

  const deviceKeyIdForDeletion = useCallback(async () => {
    const myUser = myUserRef.current || (await getUser());
    if (!myUser || !myUser.id) return null;
    const pair = await getLocalKeyPair(myUser.id).catch(() => null);
    return (pair && pair.keyId) || null;
  }, []);

  // Статусы своих сообщений берём с сервера пакетом (§6.2): доставка и
  // прочтение — серверные события, локальный оптимизм здесь запрещён.
  useEffect(() => {
    const myRole = myUserRef.current && myUserRef.current.role;
    if (!myRole) return;
    const ids = messages.filter((m) => m.sender === myRole && !m.localStatus).map((m) => m.id);
    if (!ids.length) return;
    let cancelled = false;
    fetchMessageStatuses(deletionRequest, chatId, ids)
      .then((map) => {
        if (!cancelled) setMessageStatuses((prev) => ({ ...prev, ...map }));
      })
      .catch((statusError) => {
        logDiagnostic('message_status.failed', {
          reason: statusError && statusError.message ? statusError.message : 'unknown',
        });
      });
    return () => { cancelled = true; };
  }, [messages, chatId, deletionRequest]);

  const applyRelayDeletions = useCallback(async () => {
    const deviceKeyId = await deviceKeyIdForDeletion();
    const { deleted, unacked, results } = await syncPendingDeletions(deletionRequest, deviceKeyId, {
      removeLocal: (id) => database.deleteMessage(id),
    });
    for (const result of results || []) {
      const traceId = createTraceId('del');
      traceEvent({
        traceId,
        component: 'deletion',
        eventType: 'deletion.applied',
        result: result.applied ? 'ok' : 'error',
        errorCode: result.applied ? undefined : 'DELETE_FAILED',
      });
      traceEvent({
        traceId,
        component: 'deletion',
        eventType: 'deletion.ack',
        result: result.acked ? 'ok' : 'error',
        errorCode: result.acked ? undefined : 'ACK_FAILED',
      });
    }
    if (deleted.length) {
      const gone = new Set(deleted);
      setMessages((prev) => prev.filter((m) => !gone.has(m.id)));
    }
    for (const { command, error: ackError } of unacked) {
      logDiagnostic('deletion.ack_failed', {
        messageId: command.messageId,
        reason: ackError && ackError.message ? ackError.message : 'unknown',
      });
    }
    return deleted;
  }, [deletionRequest, deviceKeyIdForDeletion]);

  /**
   * Удалить сообщение у обоих: команда уходит на сервер, локальная копия
   * удаляется сразу (оптимистично), pending-список сервера остаётся
   * источником правды для устройств, которые сейчас офлайн.
   */
  const deleteForBoth = useCallback(async (messageId) => {
    // Команда подписывается Ed25519-ключом устройства (тот же, что подписывает
    // конверты v3); сервер проверяет подпись и отклоняет неподписанное. Без
    // идентичности удаление не отправляется и локальная копия не трогается.
    const identity = await ensureV3Identity(myUserRef.current.id).catch(() => null);
    const keyId = await deviceKeyIdForDeletion();
    if (!identity || !identity.signingSecretKey || !keyId) {
      throw new Error('Удаление недоступно: устройство не имеет ключа подписи');
    }
    const traceId = createTraceId('del');
    try {
      await requestDeleteEverywhere(deletionRequest, messageId, {
        commandId: randomCommandId(),
        signingSecretKey: identity.signingSecretKey,
        keyId,
        userId: myUserRef.current.id,
        chatId,
      });
    } catch (error) {
      traceEvent({
        traceId,
        component: 'deletion',
        eventType: 'deletion.requested',
        result: 'error',
        errorCode: 'DELETE_REQUEST_FAILED',
      });
      throw error;
    }
    traceEvent({
      traceId,
      component: 'deletion',
      eventType: 'deletion.requested',
      result: 'ok',
    });
    await database.deleteMessage(messageId);
    setMessages((prev) => prev.filter((m) => m.id !== messageId));
  }, [deletionRequest, chatId]);

  // ---- E2E: participant user ids of the current chat (null on failure) ----
  const getParticipantUserIds = useCallback(async () => {
    try {
      const result = await apiFetch('/api/chats/' + chatId + '/participants');
      if (!result.ok || !Array.isArray(result.data)) {
        logDiagnostic('e2e.participants.failed', { status: result.status, phase: 'participants' });
        return null;
      }
      const ids = result.data.map((p) => p && p.userId).filter(Boolean);
      const myUser = myUserRef.current || (await getUser());
      logDiagnostic('e2e.participants.loaded', {
        participantCount: ids.length,
        ownKeyPresent: !!(myUser && ids.some((id) => String(id) === String(myUser.id))),
        phase: 'chat',
      });
      return ids;
    } catch (e) {
      return null;
    }
  }, [chatId, apiFetch]);

  /**
   * Try to build an E2E envelope for 'text':
   * - fetch participant ids and their active public keys,
   * - require EVERY participant (including us) to have a key,
   * - encrypt to all keys (so recipients + our own devices can read).
   * Returns the envelope, or null when E2E is not possible (sendMessage
   * then refuses to send: fail-closed, no plaintext path).
   */
  const getE2ERecipientKeys = useCallback(async (myUserId) => {
    try {
      if (!myUserId || !chatId) return null;
      const token = await getToken();
      if (!token) return null;

      const participantIds = await getParticipantUserIds();
      if (!participantIds || participantIds.length === 0) return null;
      if (participantIds.indexOf(myUserId) === -1) return null; // we are not a participant (e.g. admin)

      const keys = await getChatKeys(token, chatId);
      if (!allParticipantsHaveKeys(participantIds, keys)) return null;
      if (!keys.some((k) => String(k.userId) === String(myUserId))) return null;

      return keys;
    } catch (e) {
      return null;
    }
  }, [chatId, getParticipantUserIds]);

  const buildE2EEnvelope = useCallback(async (text, myUserId) => {
    if (!text) return null;
    // Wait until this device's public key has been accepted by the server.
    // The previous fire-and-forget effect treated HTTP 400 as success.
    if (e2eRegistrationPromiseRef.current) {
      await e2eRegistrationPromiseRef.current;
    }
    if (!myUserId || !chatId) return null;
    const token = await getToken();
    if (!token) return null;
    const participantIds = await getParticipantUserIds();
    if (!participantIds || participantIds.indexOf(myUserId) === -1) return null;
    const allKeys = await getChatKeysAll(token, chatId);
    const plan = planChatEncryption(participantIds, allKeys);
    logDiagnostic('e2e.key_plan', {
      participantCount: participantIds.length,
      keyCount: allKeys.length,
      missingCount: participantIds.filter((uid) => !allKeys.some((key) =>
        String(key.userId) === String(uid) && key.publicKey &&
        (key.algorithm === plan.alg || (!key.algorithm && plan.alg === 'x25519-box'))
      )).length,
      ownKeyPresent: allKeys.some((key) => String(key.userId) === String(myUserId)),
      phase: plan.alg || 'unknown',
    });
    if (!plan.complete) {
      const missing = participantIds.filter((uid) =>
        !allKeys.some((key) => String(key.userId) === String(uid) &&
          key.publicKey && (key.algorithm === plan.alg || (!key.algorithm && plan.alg === 'x25519-box')))
      );
      throw new Error(missing.length
        ? 'У собеседника нет зарегистрированного ключа шифрования. Попросите его открыть приложение и войти в этот чат, затем повторите отправку.'
        : E2E_KEY_ERROR);
    }
    return await encryptWithPlan(text, plan, { chatId, myUserId, keys: allKeys });
  }, [chatId, getParticipantUserIds]);

  // ---- Load messages (server-first, newest first for the inverted FlatList) ----
  const loadMessages = useCallback(async (reset = true) => {
    if (!chatId) return;

    // Ключ устройства должен быть создан до расшифровки: иначе сообщения
    // навсегда останутся плашкой «зашифрованное сообщение».
    if (e2eRegistrationPromiseRef.current) {
      await e2eRegistrationPromiseRef.current.catch(() => {});
    }

    try {
      setIsLoading(true);
      setError(null);

      const page = reset ? 1 : pageRef.current;
      const result = await apiFetch(`/api/chats/${chatId}/messages?page=${page}&limit=50`);

      if (!result.ok) {
        throw new Error(errText(result, 'Не удалось загрузить сообщения'));
      }

      const myUser = myUserRef.current || (await getUser());
      const rows = (result.data && result.data.data) || [];
      // Olm-сессия двигается по порядку: расшифровываем последовательно.
      const mapped = [];
      const pendingAck = [];
      for (const m of rows) {
        const item = await mapMessageWithE2E(m, myUser);
        if (!item) continue;
        mapped.push(item);
        if (item.verified) pendingAck.push({ row: m, item });
      }

      // Релей мог уже удалить доставленное; копия на этом устройстве остаётся.
      // На первой странице добавляем её к серверным строкам (сервер главнее).
      if (reset) {
        const local = await database.getMessagesForChat(chatId, 200, 0).catch(() => []);
        const seen = new Set(mapped.map((m) => m.id));
        for (const item of local) {
          if (!item || !item.id || seen.has(item.id)) continue;
          seen.add(item.id);
          mapped.push({ ...item, verified: false, fromArchive: true });
        }

        // История, пришедшая по REST (телефон был офлайн), подтверждается тем
        // же порядком: запись в SQLite → ack на релей.
        for (const { row, item } of pendingAck) {
          const envelope = getEnvelope(row);
          if (!envelope) continue;
          // Один traceId на всю пару «локальная запись → ack»: аудит Trace
          // ловит противоречие ACK_BEFORE_LOCAL_SAVE, если порядок нарушен.
          const relayTraceId = createTraceId('trc');
          const outcome = await saveThenAck({
            save: () => database.saveMessage(item),
            ack: async () => {
              const token = await getToken();
              const pair = myUser ? await getLocalKeyPair(myUser.id) : null;
              return apiRequest(token, 'POST', `/api/messages/${item.id}/ack`, {
                deviceKeyId: deviceKeyForEnvelope(envelope, pair && pair.keyId),
              });
            },
          });
          traceEvent({
            traceId: relayTraceId,
            component: 'relay',
            eventType: 'message.saved',
            result: outcome.saved ? 'ok' : 'error',
          });
          if (outcome.acked) {
            traceEvent({
              traceId: relayTraceId,
              component: 'relay',
              eventType: 'message.ack',
              result: 'ok',
            });
          }
          if (!outcome.acked) {
            traceEvent({
              traceId: relayTraceId,
              component: 'relay',
              eventType: 'message.ack',
              result: 'error',
              errorCode: 'ACK_FAILED',
            });
            logDiagnostic('relay.ack_failed', {
              messageId: item.id,
              saved: outcome.saved,
              reason: outcome.error && outcome.error.message ? outcome.error.message : 'unknown',
            });
          }
        }

        // Файлы, пришедшие по REST (телефон был офлайн), сохраняются так же,
        // как при живом сокете: сначала долговременная запись, затем ack файла.
        const deliveredFiles = mapped.filter((item) => item.file && item.verified);
        if (deliveredFiles.length > 0) {
          (async () => {
            const token = await getToken();
            for (const item of deliveredFiles) {
              try {
                await ensureDeliveredFile({
                  item,
                  file: item.file,
                  token,
                  userId: myUser && myUser.id,
                  request: (path, body) => apiRequest(token, 'POST', path, body),
                });
              } catch (error) {
                logDiagnostic('file.persist_failed', {
                  messageId: item.id,
                  reason: error && error.message ? error.message : 'unknown',
                });
              }
            }
          })().catch(() => {});
        }
      }

      // Server returns chronological order; the FlatList is inverted,
      // so the display array must be newest-first.
      mapped.reverse();

      setMessages((prev) => (reset ? mapped : [...prev, ...mapped]));

      // Команды «удалить у обоих», пришедшие пока телефон был офлайн.
      if (reset) {
        applyRelayDeletions().catch((deletionError) => {
          logDiagnostic('deletion.sync_failed', {
            reason: deletionError && deletionError.message ? deletionError.message : 'unknown',
          });
        });
      }

      const pagination = result.data && result.data.pagination;
      setHasMore(!!(pagination && Number(pagination.page) < Number(pagination.totalPages)));
      pageRef.current = reset ? 2 : page + 1;
    } catch (err) {
      setError(err.message);
    } finally {
      setIsLoading(false);
    }
  }, [chatId, apiFetch, applyRelayDeletions]);

  // Load more messages (pagination)
  const loadMoreMessages = useCallback(() => {
    if (!isLoading && hasMore) {
      loadMessages(false);
    }
  }, [isLoading, hasMore, loadMessages]);

  // Refresh messages
  const refreshMessages = useCallback(() => {
    pageRef.current = 1;
    loadMessages(true);
  }, [loadMessages]);

  // ---- Send a text message ----
  useEffect(() => {
    const user = currentUser;
    if (!mlsChat || !user || !user.id) {
      setMlsStatus(null);
      setMlsNotice('');
      return undefined;
    }
    let cancelled = false;
    let timer = null;
    const mergeIncoming = (list) => {
      if (!list || list.length === 0) return;
      setMessages((prev) => {
        const known = new Set(prev.map((m) => m.id));
        const fresh = list
          .filter((m) => !known.has(m.id))
          .map((m) => ({
            id: m.id,
            chatId,
            content: m.text,
            sender: String(m.senderUserId) === String(user.id)
              ? (user.role === 'doctor' ? 'doctor' : 'patient')
              : (String(m.senderUserId) === String(mlsChat.doctorUserId) ? 'doctor' : 'patient'),
            senderUserId: m.senderUserId,
            createdAt: m.createdAt,
            status: 'delivered',
            mls: true,
          }))
          .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
        return fresh.length ? [...fresh, ...prev] : prev;
      });
    };
    const run = async () => {
      try {
        setMlsStatus('syncing');
        const token = await getSecret('authToken');
        if (!token) throw new Error('Нет активной сессии');
        await ensureMlsRegistered(user.id, token);
        const service = await getMlsService({ userId: user.id, token });
        if (!service) throw new Error('MLS недоступен в этой сборке');
        const request = createMlsRequest({ token, baseUrl: API_BASE_URL });
        const gid = mlsChat.mlsGroupId
          ? mlsChat.mlsGroupId
          : mlsChatLib.mlsGroupIdForChat(mlsChat.chatId);
        const joined = await mlsChatLib.ensureChatGroup({
          client: service,
          request,
          chatId: mlsChat.chatId,
          mlsGroupId: gid,
        });
        if (cancelled) return;
        if (!joined.joined) {
          setMlsStatus('needs_invite');
          setMlsNotice('Устройство ещё не в MLS-группе. Ожидаем приглашение.');
          return;
        }
        const syncOnce = async () => {
          let res = await mlsChatLib.syncChatMessages({
            client: service,
            mlsGroupId: gid,
            chatId: mlsChat.chatId,
          });
          if (res && res.failed && res.failed.code === 'EPOCH_MISMATCH') {
            await mlsChatLib.addMissingDevices({
              client: service,
              request,
              chatId: mlsChat.chatId,
              mlsGroupId: gid,
            }).catch(() => null);
            res = await mlsChatLib.syncChatMessages({
              client: service,
              mlsGroupId: gid,
              chatId: mlsChat.chatId,
            });
          }
          if (!cancelled) mergeIncoming(res.messages);
          return res;
        };
        const first = await syncOnce();
        if (cancelled) return;
        setMlsStatus('ready');
        setMlsNotice(first && first.failed ? 'Часть сообщений ожидает синхронизации эпох.' : '');
        timer = setInterval(() => {
          syncOnce().catch(() => null);
        }, 4000);
      } catch (err) {
        if (!cancelled) {
          setMlsStatus('error');
          setMlsNotice(err.message || 'Ошибка MLS-синхронизации');
        }
      }
    };
    run();
    return () => {
      cancelled = true;
      if (timer) clearInterval(timer);
    };
  }, [chatId, mlsChat, currentUser, setMessages]);

  const sendMessage = useCallback(async (content, options = {}) => {
    if (!chatId || !content) return null;

    const myUser = myUserRef.current || (await getUser());
    if (mlsChatRef.current) {
      const token = await getSecret('authToken');
      const service = await getMlsService({ userId: myUser && myUser.id, token });
      if (!service) throw new Error('MLS недоступен в этой сборке');
      const info = mlsChatRef.current;
      const gid = info.mlsGroupId || mlsChatLib.mlsGroupIdForChat(info.chatId);
      const sent = await mlsChatLib.sendChatMessage({
        client: service,
        mlsGroupId: gid,
        chatId: info.chatId,
        userId: myUser.id,
        deviceId: await getMlsDeviceId(),
        text: content,
      });
      const finalMessage = {
        id: sent.id,
        chatId,
        content: sent.text,
        sender: (myUser && myUser.role) === 'doctor' ? 'doctor' : 'patient',
        createdAt: sent.createdAt,
        status: 'delivered',
        mls: true,
      };
      setMessages((prev) => (prev.some((m) => m.id === finalMessage.id) ? prev : [finalMessage, ...prev]));
      return finalMessage;
    }
    const tempId = 'tmp-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8);
    const optimistic = {
      id: tempId,
      chatId,
      // For E2E file messages 'content' is a JSON payload - show the human
      // name optimistically instead.
      content: options.optimisticContent || content,
      sender: (myUser && myUser.role) === 'doctor' ? 'doctor' : 'patient',
      createdAt: new Date().toISOString(),
      status: 'sending',
      file: options.file || null,
    };

    setMessages((prev) => [optimistic, ...prev]);
    setIsSending(true);
    const sendTraceId = createTraceId('trc');
    logDiagnostic('chat.send.started', { phase: 'encrypt', userRole: myUser && myUser.role, chatIdSuffix: String(chatId).slice(-6) });

    try {
      const body = {
        type: options.type || 'text',
        clientType: 'mobile',
        clientVersion: config.APP_VERSION,
      };
      if (options.attachments) body.attachments = options.attachments;
      if (options.paymentTransactionId) body.paymentTransactionId = options.paymentTransactionId;

      // E2E: when every participant has a key, encrypt on-device and send
      // only the ciphertext envelope (content stays empty for the server).
      // If any participant has no key yet, refuse to send (fail-closed):
      // plaintext is never sent to the server.
      const envelope = await buildE2EEnvelope(content, myUser && myUser.id);
      if (!envelope) {
        setMessages((prev) => prev.filter((m) => m.id !== tempId));
        throw new Error(E2E_KEY_ERROR);
      }
      body.envelope = envelope;
      body.content = '';
      logDiagnostic('chat.send.encrypted', { phase: 'envelope_ready', chatIdSuffix: String(chatId).slice(-6) });

      const result = await apiFetch(`/api/chats/${chatId}/messages`, {
        method: 'POST',
        body: JSON.stringify(body),
      });

      if (!result.ok) {
        setMessages((prev) => prev.filter((m) => m.id !== tempId));
        if (result.status === 402) {
          throw new Error('Недостаточно средств на тестовом балансе для платного сообщения');
        }
        throw new Error(errText(result, 'Ошибка отправки сообщения'));
      }

      logDiagnostic('chat.send.accepted', { status: result.status, phase: 'server', chatIdSuffix: String(chatId).slice(-6) });
      traceEvent({
        traceId: sendTraceId,
        component: 'chat',
        eventType: 'message.send',
        result: 'ok',
      });
      const mapped = await mapMessageWithE2E(result.data, myUser);
      // The server stores no plaintext for E2E messages; for our own message
      // we already know the text, so restore it locally after mapping.
      const finalMessage = mapped || { ...optimistic, status: 'delivered' };
      if (envelope) finalMessage.content = options.optimisticContent || content;
      finalMessage.status = 'delivered';
      setMessages((prev) => prev.map((m) => (m.id === tempId ? finalMessage : m)));
      return finalMessage;
    } catch (err) {
      traceEvent({
        traceId: sendTraceId,
        component: 'chat',
        eventType: 'message.send',
        result: 'error',
        errorCode: 'SEND_FAILED',
      });
      logDiagnostic('chat.send.failed', {
        phase: 'send',
        reason: err && err.message ? err.message : 'unknown',
        chatIdSuffix: String(chatId).slice(-6),
      });
      setError(err.message);
      return null;
    } finally {
      setIsSending(false);
    }
  }, [chatId, apiFetch, buildE2EEnvelope]);

  // ---- Chat info ----
  const loadChatInfo = useCallback(async () => {
    if (!chatId) return;

    try {
      const result = await apiFetch(`/api/chats/${chatId}`);
      if (!result.ok) return;

      const chat = result.data || {};
      const doctor = chat.doctor || {};
      const doctorUser = doctor.user || {};
      const patient = chat.patient || {};
      const patientUser = patient.user || {};

      setDoctorInfo({
        id: doctor.id,
        userId: doctorUser.id || null,
        firstName: doctorUser.firstName || '',
        lastName: doctorUser.lastName || '',
        fullName: fullName(doctorUser),
        specialtyName: doctor.category || doctor.specialtyName || '',
        category: doctor.category || '',
        clinicName: (chat.clinic && chat.clinic.name) || '',
        convenientResponseTime: doctor.convenientResponseTime || '',
      });

      setPatientInfo({
        id: patient.id,
        userId: patientUser.id || null,
        login: patient.patientNumber || fullName(patientUser),
        fullName: fullName(patientUser),
      });

      setConvenientTime(doctor.convenientResponseTime || config.DEFAULT_CONVENIENT_TIME);
      const mls = chat.type === 'group' || !!(chat.metadata && chat.metadata.mls);
      setIsGroupChat(mls);
      const info = mls
        ? { id: chat.id, chatId: chat.chatId || chat.id, mlsGroupId: chat.metadata && chat.metadata.mlsGroupId }
        : null;
      mlsChatRef.current = info;
      setMlsChat(info);
    } catch (err) {
      console.warn('loadChatInfo:', err.message);
    }
  }, [chatId, apiFetch]);

  // ---- Files of the chat ----
  const loadFiles = useCallback(async () => {
    if (!chatId) return;

    try {
      const result = await apiFetch(`/api/files?chatId=${chatId}&limit=100`);
      if (result.ok && result.data && Array.isArray(result.data.data)) {
        setFiles(result.data.data.map(mapFile));
      } else {
        setFiles([]);
      }
    } catch (err) {
      console.warn('loadFiles:', err.message);
    }
  }, [chatId, apiFetch]);

  // ---- Send a file / voice message (upload then message) ----
  // E2E: the payload is split into MCF2 chunks encrypted on-device with a
  // fresh FileKey; only ciphertext chunks are uploaded, and the FileKey rides
  // inside the message envelope via buildFileMessageContent while the manifest
  // carries it wrapped for each participant device. If any participant has
  // no key, nothing is uploaded or sent (fail-closed).
  const sendFile = useCallback(async (file, uploadOptions = {}) => {
    if (!chatId || !file) return null;

    setIsSending(true);
    try {
      const token = await getToken();
      const myUser = myUserRef.current || (await getUser());
      const myId = myUser && myUser.id;

      if (!myId || !file.uri) throw new Error(E2E_KEY_ERROR);
      const keys = await getE2ERecipientKeys(myId);
      if (!keys) throw new Error(E2E_KEY_ERROR);

      const devices = keys
        .filter((key) => key && key.publicKey && (!key.algorithm || key.algorithm === 'x25519-box'))
        .map((key) => ({
          userId: String(key.userId),
          keyId: key.keyId,
          publicKey: key.publicKey,
          signingPublicKey: key.signingPublicKey || null,
          pqPublicKey: key.pqPublicKey || null,
        }));
      if (!devices.length) {
        throw new Error('Нет активных x25519-ключей устройств для упаковки ключа файла.');
      }

      // Read the payload fully in memory (fine for voice notes and
      // documents) and encrypt it in MCF2 chunks; only ciphertext is sent.
      const payloadB64 = await FileSystem.readAsStringAsync(file.uri, {
        encoding: FileSystem.EncodingType.Base64,
      });
      const bytes = base64ToBytes(payloadB64);
      if (!bytes.length) throw new Error('Пустой файл нельзя отправить');
      const fileKey = FileKey.generate();
      const wrappedKeys = wrapFileKeyForDevices(fileKey.export(), devices);
      if (!wrappedKeys.length) {
        throw new Error('Нет активных x25519-ключей устройств для упаковки ключа файла.');
      }

      const isAudio = String(file.type || '').indexOf('audio') === 0;
      const record = await uploadMcf2File({
        token,
        bytes,
        key: fileKey,
        wrappedKeys,
        originalFilename: file.name || 'Файл',
        mimeType: file.type || 'application/octet-stream',
        chatId,
        category: isAudio ? 'audio' : 'document',
        deleteAfterDays: Math.min(30, Math.max(1, Number(uploadOptions.deleteAfterDays) || 3)),
        onProgress: uploadOptions.onProgress,
      });
      if (!record || !record.id) {
        throw new Error('Ошибка загрузки файла');
      }

      const contentOverride = buildFileMessageContent(file.name || 'Файл', fileKey.export(), file.type || '');
      if (!contentOverride) {
        try { await apiFetch(`/api/files/${record.id}`, { method: 'DELETE' }); } catch (cleanupError) { /* best-effort */ }
        throw new Error('Не удалось сформировать файловое сообщение.');
      }

      // The message content (for E2E: the JSON with the file name + key) is
      // encrypted by sendMessage into the envelope; the optimistic bubble
      // shows the human-readable file name instead.
      const message = await sendMessage(contentOverride || file.name || 'Файл', {
        type: isAudio ? 'audio' : 'file',
        attachments: [record.id],
        optimisticContent: file.name || 'Файл',
        file: {
          id: record.id,
          name: file.name || 'Файл',
          size: file.size || 0,
          type: file.type || '',
          url: `${API_BASE_URL}/api/files/${record.id}/download`,
        },
      });

      if (!message) {
        // The ciphertext is useless without the E2E-wrapped file key in its
        // chat message. Remove the uploaded object if message delivery failed.
        try {
          const cleanupResult = await apiFetch(`/api/files/${record.id}`, { method: 'DELETE' });
          if (!cleanupResult.ok) {
            throw new Error(`file cleanup returned HTTP ${cleanupResult.status}`);
          }
        } catch (cleanupError) {
          console.warn('Failed to clean file after message-send failure:', cleanupError.message);
        }
        throw new Error('Файл загружен, но защищённое сообщение не отправлено. Повторите попытку.');
      }

      // Refresh the files panel
      loadFiles();
      return message;
    } catch (err) {
      setError(err.message);
      return null;
    } finally {
      setIsSending(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chatId, sendMessage, loadFiles, getE2ERecipientKeys, apiFetch]);

  // ---- Mark messages as read ----
  const markMessagesAsRead = useCallback(async () => {
    if (!chatId) return;

    try {
      await apiFetch(`/api/chats/${chatId}/read`, { method: 'POST', body: JSON.stringify({}) });
      setUnreadCount(0);
    } catch (err) {
      console.warn('markMessagesAsRead:', err.message);
    }
  }, [chatId, apiFetch]);

  // ---- Typing indicator ----
  const setTypingStatus = useCallback(async (typing) => {
    if (!chatId) return;
    try {
      const socket = await chatService.connectWebSocket(await getToken());
      socket.emit('typing', { chatId, isTyping: !!typing });
    } catch (err) {
      // Socket unavailable: typing indicators are best-effort only
    }
  }, [chatId]);

  // ---- Chat list ----
  const getChatList = useCallback(async () => {
    try {
      if (e2eRegistrationPromiseRef.current) {
        await e2eRegistrationPromiseRef.current.catch(() => {});
      }
      const myUser = myUserRef.current || (await getUser());
      const result = await apiFetch('/api/chats?page=1&limit=100');
      if (!result.ok) {
        throw new Error(errText(result, 'Не удалось загрузить чаты'));
      }
      const rows = (result.data && result.data.data) || [];
      const items = rows.map((c) => mapChatListItem(c, myUser));
      return decryptChatPreviews(items, myUser && myUser.id ? String(myUser.id) : null);
    } catch (err) {
      setError(err.message);
      return [];
    }
  }, [apiFetch]);

  // ---- Search (client-side filter over the server chat list) ----
  const searchChats = useCallback(async (query) => {
    const chats = await getChatList();
    if (!query || !query.trim()) return chats;

    const q = query.trim().toLowerCase();
    return chats.filter((chat) =>
      (chat.title && chat.title.toLowerCase().includes(q)) ||
      (chat.doctorName && chat.doctorName.toLowerCase().includes(q)) ||
      (chat.clinicName && chat.clinicName.toLowerCase().includes(q)) ||
      (chat.specialtyName && chat.specialtyName.toLowerCase().includes(q)) ||
      (chat.patientLogin && chat.patientLogin.toLowerCase().includes(q))
    );
  }, [getChatList]);

  // ---- Unread count for a chat ----
  const getUnreadCount = useCallback(async (targetId) => {
    try {
      const list = await getChatList();
      const chat = list.find((c) => c.id === targetId || c.chatId === targetId);
      return chat ? chat.unreadCount || 0 : 0;
    } catch (err) {
      return 0;
    }
  }, [getChatList]);

  // ---- Create chat (patient side, after scanning a doctor QR) ----
  const createChat = useCallback(async (doctorId, clinicId, patientLogin) => {
    try {
      const myUser = myUserRef.current || (await getUser());
      const patientId = (myUser && myUser.patientProfile && myUser.patientProfile.id) || null;

      const body = {
        doctorId,
        patientId,
        createdBy: 'patient',
      };
      if (clinicId) body.clinicId = clinicId;

      const result = await apiFetch('/api/chats', { method: 'POST', body: JSON.stringify(body) });
      if (!result.ok) {
        throw new Error(errText(result, 'Не удалось создать чат'));
      }
      const myUser2 = myUserRef.current || myUser;
      return mapChatListItem(result.data, myUser2);
    } catch (err) {
      setError(err.message);
      return null;
    }
  }, [apiFetch]);

  // ---- Join chat via QR code ----
  const joinChatViaQR = useCallback(async (qrData) => {
    try {
      let payload = null;
      try {
        payload = typeof qrData === 'string' ? JSON.parse(qrData) : qrData;
      } catch (e) {
        payload = null;
      }

      // Case 1: QR contains the human-readable chatId
      if (typeof qrData === 'string' && !payload) {
        const token = await getToken();
        const result = await chatService.joinChatViaQR(token, qrData);
        if (result && result.id) {
          return { success: true, chatId: result.id, chat: result };
        }
      }

      // Case 2: QR contains doctor info (patient starts a new chat)
      if (payload && (payload.type === 'medchat_doctor' || payload.doctorId)) {
        const chat = await createChat(payload.doctorId, payload.clinicId, '');
        if (chat) {
          return { success: true, chatId: chat.id, chat };
        }
        throw new Error('Ошибка создания чата');
      }

      throw new Error('Неверный QR код');
    } catch (err) {
      setError(err.message);
      return { success: false, message: err.message };
    }
  }, [createChat]);

  // ---- Clear error ----
  const clearError = useCallback(() => {
    setError(null);
  }, []);

  // ---- Initialize when chatId changes ----
  useEffect(() => {
    if (chatId) {
      pageRef.current = 1;
      loadMessages(true);
      loadChatInfo();
      loadFiles();
      markMessagesAsRead();
    } else {
      setMessages([]);
      setDoctorInfo(null);
      setPatientInfo(null);
      setFiles([]);
    }
  }, [chatId, loadMessages, loadChatInfo, loadFiles, markMessagesAsRead]);

  // ---- Real-time updates over Socket.IO ----
  useEffect(() => {
    if (!chatId) return undefined;

    let disposed = false;
    let socket = null;
    let joinHandler = null;

    const handleNewMessage = async (msg) => {
      if (!msg) return;
      if (msg.chatId && msg.chatId !== chatId) return;

      const myUser = myUserRef.current;
      // Own messages are already added optimistically by sendMessage
      if (myUser && msg.senderId === myUser.id) return;

      const mapped = await mapMessageWithE2E(msg, myUser);
      if (!mapped || disposed) return;

      const envelope = getEnvelope(msg);
      if (envelope && mapped.verified) {
        // Релей удаляет свою копию по последнему ack: сначала запись в SQLite,
        // только потом подтверждение. Не сохранилось — ack не уходит.
        const outcome = await saveThenAck({
          save: () => database.saveMessage(mapped),
          ack: async () => {
            const token = await getToken();
            const pair = myUser ? await getLocalKeyPair(myUser.id) : null;
            return apiRequest(token, 'POST', `/api/messages/${mapped.id}/ack`, {
              deviceKeyId: deviceKeyForEnvelope(envelope, pair && pair.keyId),
            });
          },
        });
        if (!outcome.acked) {
          logDiagnostic('relay.ack_failed', {
            messageId: mapped.id,
            saved: outcome.saved,
            reason: outcome.error && outcome.error.message ? outcome.error.message : 'unknown',
          });
        }
      }

      setMessages((prev) => (prev.some((m) => m.id === mapped.id) ? prev : [mapped, ...prev]));
      markMessagesAsRead();

      // Файл сохраняется автоматически после доставки, даже если врач не открыл
      // чат: байты ложатся в долговременный каталог, и только потом уходит ack.
      if (mapped.file) {
        getToken()
          .then((token) =>
            ensureDeliveredFile({
              item: mapped,
              file: mapped.file,
              token,
              userId: myUser && myUser.id,
              request: (path, body) => apiRequest(token, 'POST', path, body),
            })
          )
          .catch((error) => {
            logDiagnostic('file.persist_failed', {
              messageId: mapped.id,
              reason: error && error.message ? error.message : 'unknown',
            });
          });
      }
    };

    const handleUserTyping = (data) => {
      if (!data) return;
      if (data.chatId && data.chatId !== chatId) return;

      const myUser = myUserRef.current;
      if (myUser && data.userId === myUser.id) return;

      setIsTyping(!!data.isTyping);
      if (typingTimeoutRef.current) {
        clearTimeout(typingTimeoutRef.current);
      }
      if (data.isTyping) {
        typingTimeoutRef.current = setTimeout(() => setIsTyping(false), 4000);
      }
    };

    // Статусы приходят push-событием после подтверждения доставки на устройстве
    // собеседника: без него «Принято» появлялось бы только при перезагрузке.
    const handleMessageStatus = (payload) => {
      if (!payload || String(payload.chatId) !== String(chatId)) return;
      if (!Array.isArray(payload.statuses)) return;
      setMessageStatuses((prev) => {
        const next = { ...prev };
        for (const row of payload.statuses) {
          if (row && row.messageId && row.status) next[String(row.messageId)] = row.status;
        }
        return next;
      });
    };

    // «Удалить у обоих»: сервер сигналит всем устройствам пользователя, поэтому
    // по сигналу забираем pending-список своего ключа, а не подтверждаем вслепую
    // чужой tombstone (сервер ответил бы 403).
    const handleDeletion = () => {
      applyRelayDeletions().catch((deletionError) => {
        logDiagnostic('deletion.sync_failed', {
          reason: deletionError && deletionError.message ? deletionError.message : 'unknown',
        });
      });
    };

    (async () => {
      try {
        socket = await chatService.connectWebSocket(await getToken());
        if (disposed) return;

        socket.on('newMessage', handleNewMessage);
        socket.on('userTyping', handleUserTyping);
        socket.on('messageDeletedEverywhere', handleDeletion);
        socket.on('messageStatus', handleMessageStatus);

        // (Re)join the chat room; server verifies membership in the DB
        joinHandler = () => {
          socket.emit('joinChat', chatId, (resp) => {
            if (resp && resp.error) {
              console.warn('joinChat:', resp.error);
            }
          });
        };
        joinHandler();
        socket.on('connect', joinHandler);
      } catch (err) {
        // REST-only mode: messages still work, just without live updates
        console.warn('WebSocket unavailable, REST-only mode:', err.message);
      }
    })();

    return () => {
      disposed = true;
      if (typingTimeoutRef.current) {
        clearTimeout(typingTimeoutRef.current);
      }
      if (socket) {
        if (joinHandler) {
          socket.off('connect', joinHandler);
        }
        socket.off('newMessage', handleNewMessage);
        socket.off('userTyping', handleUserTyping);
        socket.off('messageDeletedEverywhere', handleDeletion);
        socket.off('messageStatus', handleMessageStatus);
        try {
          socket.emit('leaveChat', chatId);
        } catch (e) {
          // ignore
        }
      }
    };
  }, [chatId, markMessagesAsRead, applyRelayDeletions]);

  return {
    // State
    messages,
    isLoading,
    error,
    hasMore,
    isSending,
    convenientTime,
    doctorInfo,
    patientInfo,
    isGroupChat,
    unreadCount,
    files,
    isTyping,
    mlsStatus,
    mlsNotice,
    messagesEndRef,

    // Actions
    loadMessages,
    loadMoreMessages,
    refreshMessages,
    sendMessage,
    sendFile,
    deleteForBoth,
    messageStatuses,
    loadChatInfo,
    loadFiles,
    markMessagesAsRead,
    setTypingStatus,
    getChatList,
    createChat,
    joinChatViaQR,
    searchChats,
    getUnreadCount,
    clearError,
  };
};

export default useChat;
