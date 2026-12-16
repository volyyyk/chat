'use strict';

/**
 * Эфемерный сигналинг 1:1 звонков (WebRTC: SDP и ICE).
 *
 * Сервер только пересылает сообщения участникам комнаты чата и ничего не
 * хранит: ни SDP, ни ICE-кандидаты, ни ключи E2EE звонка не пишутся в БД,
 * журналы и Trace. Проверяются членство в чате, формат и размер полезной
 * нагрузки, частота событий.
 */

const CALL_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
const PUB_KEY_RE = /^[A-Za-z0-9+/_-]{40,64}={0,2}$/;
const ROOM_RE = /^chat:[A-Za-z0-9:_-]{1,80}$/;
const MAX_SDP = 20000;
const MAX_CANDIDATE = 1024;
const MAX_ID = 64;

const ALLOWED_KEYS = {
  invite: new Set(['sdp', 'pub', 'video']),
  accept: new Set(['sdp', 'pub']),
  decline: new Set([]),
  hangup: new Set([]),
  ice: new Set(['candidate']),
};

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isShortString(value, max = MAX_ID) {
  return typeof value === 'string' && value.length > 0 && value.length <= max;
}

function validateCandidate(candidate) {
  if (candidate === null) return true;
  if (!isPlainObject(candidate)) return false;
  const keys = Object.keys(candidate);
  if (keys.some((key) => !['candidate', 'sdpMid', 'sdpMLineIndex', 'usernameFragment'].includes(key))) {
    return false;
  }
  if (typeof candidate.candidate !== 'string' || candidate.candidate.length > MAX_CANDIDATE) {
    return false;
  }
  if (candidate.sdpMid !== null && candidate.sdpMid !== undefined && !isShortString(candidate.sdpMid)) {
    return false;
  }
  if (
    candidate.sdpMLineIndex !== null &&
    candidate.sdpMLineIndex !== undefined &&
    !(Number.isInteger(candidate.sdpMLineIndex) && candidate.sdpMLineIndex >= 0 && candidate.sdpMLineIndex < 64)
  ) {
    return false;
  }
  if (
    candidate.usernameFragment !== null &&
    candidate.usernameFragment !== undefined &&
    !(typeof candidate.usernameFragment === 'string' && candidate.usernameFragment.length <= 256)
  ) {
    return false;
  }
  return true;
}

/**
 * @returns {{ ok: true, value: { chatId, callId, to, kind, payload } } | { ok: false, error: string }}
 */
function validateCallSignal(raw) {
  if (!isPlainObject(raw)) return { ok: false, error: 'bad_payload' };
  const { chatId, callId, to, kind, payload } = raw;
  if (!isShortString(chatId, MAX_ID) || !ROOM_RE.test('chat:' + chatId)) {
    return { ok: false, error: 'bad_chat' };
  }
  if (typeof callId !== 'string' || !CALL_ID_RE.test(callId)) {
    return { ok: false, error: 'bad_call_id' };
  }
  if (to !== undefined && to !== null && !isShortString(String(to), MAX_ID)) {
    return { ok: false, error: 'bad_recipient' };
  }
  const allowed = ALLOWED_KEYS[kind];
  if (!allowed) return { ok: false, error: 'bad_kind' };
  if (!isPlainObject(payload)) return { ok: false, error: 'bad_payload' };
  const keys = Object.keys(payload);
  if (keys.some((key) => !allowed.has(key))) return { ok: false, error: 'bad_payload' };

  const clean = {};
  if (kind === 'invite' || kind === 'accept') {
    if (typeof payload.sdp !== 'string' || payload.sdp.length < 10 || payload.sdp.length > MAX_SDP) {
      return { ok: false, error: 'bad_sdp' };
    }
    if (typeof payload.pub !== 'string' || !PUB_KEY_RE.test(payload.pub)) {
      return { ok: false, error: 'bad_key' };
    }
    clean.sdp = payload.sdp;
    clean.pub = payload.pub;
    if (kind === 'invite') {
      if (payload.video !== undefined && typeof payload.video !== 'boolean') {
        return { ok: false, error: 'bad_payload' };
      }
      clean.video = payload.video === true;
    }
  } else if (kind === 'ice') {
    if (!validateCandidate(payload.candidate)) return { ok: false, error: 'bad_candidate' };
    clean.candidate = payload.candidate;
  }

  return { ok: true, value: { chatId, callId, to: to === undefined ? null : to, kind, payload: clean } };
}

/**
 * Подключает обработчик `call:signal` к уже аутентифицированному сокету.
 */
function registerCallSignaling({ socket, resolveChatAccess, wsRateLimiter, logger }) {
  socket.on('call:signal', async (raw, cb) => {
    const reply = (data) => {
      if (typeof cb === 'function') cb(data);
    };
    if (!socket.user || !socket.user.id) {
      reply({ error: 'unauthorized' });
      return;
    }
    if (!(await wsRateLimiter.track(socket, 'call'))) {
      reply({ error: 'rate_limited' });
      return;
    }
    const checked = validateCallSignal(raw);
    if (!checked.ok) {
      reply({ error: checked.error });
      return;
    }
    const { chatId, callId, to, kind, payload } = checked.value;
    const room = 'chat:' + chatId;
    if (!socket.rooms.has(room)) {
      reply({ error: 'forbidden' });
      return;
    }
    try {
      const chat = await resolveChatAccess(socket.user, chatId);
      if (!chat || !(await resolveChatAccess(socket.user, chat.id))) {
        reply({ error: 'forbidden' });
        return;
      }
    } catch (error) {
      if (logger && typeof logger.warn === 'function') {
        logger.warn('call:signal chat access check failed');
      }
      reply({ error: 'server_error' });
      return;
    }
    socket.to(room).emit('call:signal', {
      chatId,
      callId,
      kind,
      payload,
      from: socket.user.id,
      to: to === null ? null : String(to),
    });
    reply({ ok: true });
  });
}

module.exports = {
  registerCallSignaling,
  validateCallSignal,
  ALLOWED_KEYS,
};
