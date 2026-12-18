'use strict';

/**
 * Эфемерный сигналинг 1:1 звонков (WebRTC: SDP и ICE).
 *
 * Сервер только пересылает сообщения участникам комнаты чата и ничего не
 * хранит: ни SDP, ни ICE-кандидаты, ни ключи E2EE звонка не пишутся в БД,
 * журналы и Trace. Проверяются членство в чате, формат и размер полезной
 * нагрузки, частота событий.
 */

const { defaultSfu } = require('./groupCallSfu');

const CALL_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
const PUB_KEY_RE = /^[A-Za-z0-9+/_-]{40,64}={0,2}$/;
const ROOM_RE = /^chat:[A-Za-z0-9:_-]{1,80}$/;
const MAX_SDP = 20000;
const MAX_CANDIDATE = 1024;
const MAX_ID = 64;

const ALLOWED_KEYS = {
  invite: new Set(['sdp', 'pub', 'video', 'e2ee']),
  accept: new Set(['sdp', 'pub', 'e2ee']),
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
    if (payload.e2ee !== undefined) {
      if (typeof payload.e2ee !== 'boolean') {
        return { ok: false, error: 'bad_payload' };
      }
      clean.e2ee = payload.e2ee;
    }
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

const GROUP_KINDS = {
  group_join: new Set(['pub', 'video', 'transport', 'mesh']),
  group_leave: new Set([]),
  group_peer: new Set(['pub', 'video', 'epoch', 'transport', 'mesh']),
  group_key: new Set(['epoch', 'to', 'envelope']),
  group_frame: new Set(['epoch', 'kind', 'frame']),
  group_subscribe: new Set(['audio', 'video']),
  group_rtc: new Set(['to', 'type', 'data']),
};
const GROUP_TRANSPORTS = new Set(['frame', 'mesh']);
const GROUP_RTC_TYPES = new Set(['offer', 'answer', 'ice']);
const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/;
const GROUP_ENVELOPE_CHARS = 80;
const GROUP_FRAME_MIN_CHARS = 44;
const GROUP_FRAME_MIN_BYTES = 1 + 4 + 12 + 16;
const MAX_GROUP_FRAME = 131072;
const MAX_EPOCH = 4294967295;

function isEpoch(value) {
  return Number.isInteger(value) && value >= 0 && value <= MAX_EPOCH;
}

function isBase64OfLength(value, minChars, maxChars) {
  if (typeof value !== 'string') return false;
  if (value.length < minChars || value.length > maxChars) return false;
  if (value.length % 4 !== 0) return false;
  return BASE64_RE.test(value);
}

function base64ByteLength(value) {
  const padding = value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0;
  return (value.length / 4) * 3 - padding;
}

/**
 * Групповой сигналинг видит только публичные ключи, номера epoch и
 * непрозрачные base64-обёртки/кадры. Любое лишнее поле (например, открытый
 * текст сообщения или медиа) отклоняется, ключи и медиа в payload не
 * принимаются.
 *
 * @returns {{ ok: true, value: { chatId, callId, to, kind, payload } } | { ok: false, error: string }}
 */
function validateGroupSignal(raw) {
  if (!isPlainObject(raw)) return { ok: false, error: 'bad_payload' };
  const { chatId, callId, to, kind, payload } = raw;
  if (!isShortString(chatId, MAX_ID) || !ROOM_RE.test('chat:' + chatId)) {
    return { ok: false, error: 'bad_chat' };
  }
  if (typeof callId !== 'string' || !CALL_ID_RE.test(callId)) {
    return { ok: false, error: 'bad_call_id' };
  }
  const allowed = GROUP_KINDS[kind];
  if (!allowed) return { ok: false, error: 'bad_kind' };
  if (!isPlainObject(payload)) return { ok: false, error: 'bad_payload' };
  const keys = Object.keys(payload);
  if (keys.some((key) => !allowed.has(key))) return { ok: false, error: 'bad_payload' };

  const clean = {};
  let recipient = null;
  if (kind === 'group_join' || kind === 'group_peer') {
    if (typeof payload.pub !== 'string' || !PUB_KEY_RE.test(payload.pub)) {
      return { ok: false, error: 'bad_key' };
    }
    if (payload.video !== undefined && typeof payload.video !== 'boolean') {
      return { ok: false, error: 'bad_payload' };
    }
    if (payload.transport !== undefined) {
      if (!GROUP_TRANSPORTS.has(payload.transport)) {
        return { ok: false, error: 'bad_payload' };
      }
      clean.transport = payload.transport;
    }
    if (payload.mesh !== undefined) {
      if (typeof payload.mesh !== 'boolean') return { ok: false, error: 'bad_payload' };
      clean.mesh = payload.mesh;
    }
    clean.pub = payload.pub;
    clean.video = payload.video === true;
    if (kind === 'group_peer') {
      if (!isShortString(to, MAX_ID)) return { ok: false, error: 'bad_recipient' };
      if (payload.epoch !== undefined && !isEpoch(payload.epoch)) {
        return { ok: false, error: 'bad_epoch' };
      }
      if (payload.epoch !== undefined) clean.epoch = payload.epoch;
      recipient = to;
    }
  } else if (kind === 'group_leave') {
    if (to !== undefined && to !== null && to !== '') return { ok: false, error: 'bad_recipient' };
  } else if (kind === 'group_key') {
    if (!isEpoch(payload.epoch)) return { ok: false, error: 'bad_epoch' };
    if (!isShortString(payload.to, MAX_ID)) return { ok: false, error: 'bad_recipient' };
    if (
      !isBase64OfLength(payload.envelope, GROUP_ENVELOPE_CHARS, GROUP_ENVELOPE_CHARS) ||
      base64ByteLength(payload.envelope) !== 60
    ) {
      return { ok: false, error: 'bad_key' };
    }
    clean.epoch = payload.epoch;
    clean.to = payload.to;
    clean.envelope = payload.envelope;
    recipient = payload.to;
  } else if (kind === 'group_frame') {
    if (!isEpoch(payload.epoch)) return { ok: false, error: 'bad_epoch' };
    if (payload.kind !== 'audio' && payload.kind !== 'video') {
      return { ok: false, error: 'bad_media_kind' };
    }
    if (
      !isBase64OfLength(payload.frame, GROUP_FRAME_MIN_CHARS, MAX_GROUP_FRAME) ||
      base64ByteLength(payload.frame) < GROUP_FRAME_MIN_BYTES
    ) {
      return { ok: false, error: 'bad_frame' };
    }
    clean.epoch = payload.epoch;
    clean.kind = payload.kind;
    clean.frame = payload.frame;
  } else if (kind === 'group_rtc') {
    // Mesh-режим группового звонка: SDP/ICE одного участника другому через
    // сервер как непрозрачная строка. Сервер не разбирает содержимое.
    if (!isShortString(payload.to, MAX_ID)) return { ok: false, error: 'bad_recipient' };
    if (!GROUP_RTC_TYPES.has(payload.type)) return { ok: false, error: 'bad_payload' };
    if (typeof payload.data !== 'string' || payload.data.length < 2 || payload.data.length > MAX_GROUP_FRAME) {
      return { ok: false, error: 'bad_payload' };
    }
    clean.to = payload.to;
    clean.type = payload.type;
    clean.data = payload.data;
    recipient = payload.to;
  } else if (kind === 'group_subscribe') {
    if (payload.audio !== undefined && typeof payload.audio !== 'boolean') {
      return { ok: false, error: 'bad_payload' };
    }
    if (payload.video !== undefined && typeof payload.video !== 'boolean') {
      return { ok: false, error: 'bad_payload' };
    }
    if (payload.audio === undefined && payload.video === undefined) {
      return { ok: false, error: 'bad_payload' };
    }
    if (payload.audio !== undefined) clean.audio = payload.audio;
    if (payload.video !== undefined) clean.video = payload.video;
  }

  return { ok: true, value: { chatId, callId, to: recipient, kind, payload: clean } };
}

/**
 * Подключает групповой `call:group` к аутентифицированному сокету. Сервер
 * ничего не хранит и не расшифровывает: проверяет членство в чате, формат,
 * размер и частоту, затем пересылает сообщение в комнату чата.
 */
function registerGroupCallSignaling({
  socket,
  resolveChatAccess,
  wsRateLimiter,
  logger,
  sfu = defaultSfu,
  deliver = null,
}) {
  const socketId = socket.id || 'local:' + (socket.user ? socket.user.id : 'anon');
  if (typeof socket.once === 'function') {
    socket.once('disconnect', () => sfu.removeSocket(socketId));
  }
  const emitTo = (target, message) => {
    if (deliver) {
      deliver(target, message);
      return true;
    }
    if (socket.nsp && typeof socket.nsp.to === 'function') {
      socket.nsp.to(target).emit('call:group', message);
      return true;
    }
    return false;
  };
  socket.on('call:group', async (raw, cb) => {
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
    const checked = validateGroupSignal(raw);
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
        logger.warn('call:group chat access check failed');
      }
      reply({ error: 'server_error' });
      return;
    }
    const message = {
      chatId,
      callId,
      kind,
      payload,
      from: socket.user.id,
      to,
    };
    if (kind === 'group_join') {
      sfu.join({ chatId, callId, socketId, userId: socket.user.id, video: payload.video === true });
    } else if (kind === 'group_leave') {
      sfu.leave({ chatId, callId, socketId });
    } else if (kind === 'group_subscribe') {
      sfu.setSubscription({
        chatId,
        callId,
        socketId,
        audio: payload.audio,
        video: payload.video,
      });
    } else if (kind === 'group_frame') {
      const routed = sfu.routeFrame({
        chatId,
        callId,
        socketId,
        kind: payload.kind,
        frame: payload.frame,
      });
      let sent = 0;
      for (const target of routed.targets) {
        if (emitTo(target, message)) sent += 1;
      }
      if (sent === 0 && routed.targets.length > 0) {
        socket.to(room).emit('call:group', message);
      }
      reply({ ok: true, recipients: sent });
      return;
    }
    socket.to(room).emit('call:group', message);
    reply({ ok: true });
  });
}

module.exports = {
  registerCallSignaling,
  validateCallSignal,
  registerGroupCallSignaling,
  validateGroupSignal,
  ALLOWED_KEYS,
  GROUP_KINDS,
};
