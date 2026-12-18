/**
 * Сессия группового звонка с frame-level E2EE поверх `call:group`.
 *
 * Сервер только пересылает публичные ключи, номера epoch, персональные
 * обёртки sender-ключей и непрозрачные зашифрованные кадры. Каждый участник
 * генерирует свой sender key на epoch и шифрует им свои медиакадры; при
 * входе нового участника существующие участники доставляют ему ключ через
 * `group_peer` + `group_key`, при выходе — epoch увеличивается, старые ключи
 * и приёмники сбрасываются. Сервер не может расшифровать ни ключи, ни
 * медиа: он видит только base64-обёртки и кадры.
 */
import {
  computeGroupSas,
  createGroupFrameCipher,
  createGroupFrameReceiver,
  generateGroupKeyPair,
  generateSenderKey,
  openSenderKey,
  sealSenderKey,
} from './groupCallCrypto.js';
import { createTraceId, traceEvent } from './trace.js';

const PUB_KEY_BYTES = 32;
const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/;
const ACK_TIMEOUT_MS = 15000;
const MAX_PARTICIPANTS = 16;
const MAX_EPOCH = 0xffffffff;
const TRANSPORT_FRAME = 'frame';
const TRANSPORT_MESH = 'mesh';
const SAS_EPOCH = 1;
const RTC_TYPES = new Set(['offer', 'answer', 'ice']);
const MAX_RTC_DATA = 131072;

function toBase64(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}

function fromBase64(text) {
  if (typeof text !== 'string' || !BASE64_RE.test(text)) throw new Error('GROUP_ENCODING_INVALID');
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function decodePublicKey(text) {
  if (typeof text !== 'string' || text.length !== 44 || !BASE64_RE.test(text)) return null;
  try {
    const bytes = fromBase64(text);
    return bytes.length === PUB_KEY_BYTES ? bytes : null;
  } catch (error) {
    return null;
  }
}

export function createGroupCallSession({
  socket,
  chatId,
  callId,
  myUserId,
  initialEpoch = 1,
  onState,
  onParticipants,
  onFrame,
  onRtc,
  onSas,
  onError,
}) {
  if (!socket || typeof socket.emit !== 'function' || typeof socket.on !== 'function') {
    throw new Error('GROUP_SOCKET_INVALID');
  }
  if (!chatId || !callId || !myUserId) throw new Error('GROUP_SESSION_INVALID');

  const selfId = String(myUserId);
  const keyPair = generateGroupKeyPair();
  const traceId = createTraceId('gcall');

  let state = 'idle';
  let epoch = Number.isInteger(initialEpoch) && initialEpoch >= 0 && initialEpoch <= MAX_EPOCH ? initialEpoch : 1;
  let video = false;
  let ended = false;
  let senderKey = null;
  let senderKeyEpoch = -1;

  const participants = new Map();
  const senderKeys = new Map();
  const receivers = new Map();
  const ciphers = new Map();
  const pendingKeys = new Map();
  const queuedSignals = [];
  const stats = { rejectedFrames: 0, rejectedKeys: 0 };

  function report(code) {
    traceEvent({
      traceId,
      component: 'call',
      eventType: 'call.group.error',
      result: 'error',
      errorCode: code,
    });
    if (onError) onError(code);
  }

  function setState(next, detail) {
    state = next;
    if (onState) onState(next, detail);
  }

  function snapshotParticipants() {
    const list = [{ userId: selfId, publicKey: keyPair.publicKey, video, self: true, transport: TRANSPORT_FRAME, meshCapable: true }];
    for (const [userId, peer] of participants.entries()) {
      list.push({
        userId,
        publicKey: peer.publicKey,
        video: peer.video,
        self: false,
        transport: peer.transport,
        meshCapable: peer.meshCapable,
      });
    }
    return list;
  }

  function isMeshEntry(entry) {
    return entry.transport === TRANSPORT_MESH || entry.meshCapable === true;
  }

  function publishParticipants() {
    if (onParticipants) onParticipants(snapshotParticipants());
  }

  function emitGroup(kind, payload, to = null) {
    return new Promise((resolve) => {
      let settled = false;
      const timer = setTimeout(() => finish({ error: 'timeout' }), ACK_TIMEOUT_MS);
      function finish(result) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(result || { ok: true });
      }
      try {
        socket.emit('call:group', { chatId, callId, to, kind, payload }, finish);
      } catch (error) {
        finish({ error: 'emit_failed' });
      }
    });
  }

  function emitSas() {
    if (!onSas) return;
    try {
      const sas = computeGroupSas({
        callId,
        epoch: SAS_EPOCH,
        publicKeys: snapshotParticipants()
          .filter(isMeshEntry)
          .map((entry) => entry.publicKey),
      });
      onSas(sas, epoch);
    } catch (error) {
      report('GROUP_SAS_FAILED');
    }
  }

  function ensureSenderKey() {
    if (!senderKey || senderKeyEpoch !== epoch) {
      senderKey = generateSenderKey();
      senderKeyEpoch = epoch;
      ciphers.delete(`${epoch}:audio`);
      ciphers.delete(`${epoch}:video`);
    }
    return senderKey;
  }

  function localCipher(kind) {
    const cacheKey = `${epoch}:${kind}`;
    let cipher = ciphers.get(cacheKey);
    if (!cipher) {
      cipher = createGroupFrameCipher({
        key: ensureSenderKey(),
        callId,
        epoch,
        senderId: selfId,
        kind,
      });
      ciphers.set(cacheKey, cipher);
    }
    return cipher;
  }

  async function deliverSenderKey(recipientId) {
    const peer = participants.get(recipientId);
    if (!peer || peer.transport === 'mesh' || ended) return;
    const keyForEpoch = ensureSenderKey();
    const targetEpoch = epoch;
    let envelope;
    try {
      envelope = sealSenderKey({
        callId,
        epoch: targetEpoch,
        senderId: selfId,
        recipientId,
        senderSecretKey: keyPair.secretKey,
        recipientPublicKey: peer.publicKey,
        senderKey: keyForEpoch,
      });
    } catch (error) {
      report('GROUP_KEY_SEAL_FAILED');
      return;
    }
    const result = await emitGroup('group_key', { epoch: targetEpoch, to: recipientId, envelope }, recipientId);
    if (result && result.error) report('GROUP_KEY_SEND_FAILED');
  }

  async function sendPeerInfo(recipientId) {
    const result = await emitGroup(
      'group_peer',
      { pub: keyPair.publicKey, video, epoch, transport: TRANSPORT_FRAME, mesh: true },
      recipientId
    );
    if (result && result.error) report('GROUP_PEER_SEND_FAILED');
  }

  function addParticipant(userId, publicKey, isVideo, transport, meshCapable) {
    if (userId === selfId) return false;
    const normalizedTransport = transport === TRANSPORT_MESH ? TRANSPORT_MESH : TRANSPORT_FRAME;
    const normalizedMesh = meshCapable === true;
    const existing = participants.get(userId);
    if (existing) {
      if (existing.publicKey !== publicKey) {
        report('GROUP_KEY_CHANGED');
        return false;
      }
      let changed = false;
      if (existing.video !== Boolean(isVideo)) {
        existing.video = Boolean(isVideo);
        changed = true;
      }
      if (existing.transport !== normalizedTransport) {
        existing.transport = normalizedTransport;
        changed = true;
      }
      if (existing.meshCapable !== normalizedMesh) {
        existing.meshCapable = normalizedMesh;
        changed = true;
      }
      if (changed) publishParticipants();
      return false;
    }
    if (participants.size + 2 > MAX_PARTICIPANTS) {
      report('GROUP_FULL');
      return false;
    }
    participants.set(userId, {
      publicKey,
      video: Boolean(isVideo),
      transport: normalizedTransport,
      meshCapable: normalizedMesh,
    });
    publishParticipants();
    return true;
  }

  function tryStoredKey(from, keyEpoch, envelope) {
    if (keyEpoch < epoch) return;
    if (keyEpoch > epoch) {
      pendingKeys.set(`${from}:${keyEpoch}`, { epoch: keyEpoch, envelope });
      return;
    }
    if (senderKeys.has(from)) return;
    const peer = participants.get(from);
    if (!peer) {
      pendingKeys.set(`${from}:${keyEpoch}`, { epoch: keyEpoch, envelope });
      return;
    }
    let key;
    try {
      key = openSenderKey({
        callId,
        epoch: keyEpoch,
        senderId: from,
        recipientId: selfId,
        recipientSecretKey: keyPair.secretKey,
        senderPublicKey: peer.publicKey,
        envelope,
      });
    } catch (error) {
      stats.rejectedKeys += 1;
      report('GROUP_KEY_UNWRAP_FAILED');
      return;
    }
    senderKeys.set(from, key);
    receivers.delete(`${from}:audio`);
    receivers.delete(`${from}:video`);
    emitSas();
  }

  function flushPendingKeys(from) {
    const pending = pendingKeys.get(`${from}:${epoch}`);
    if (!pending) return;
    pendingKeys.delete(`${from}:${epoch}`);
    tryStoredKey(from, pending.epoch, pending.envelope);
  }

  function rotateEpoch() {
    if (ended) return;
    if (epoch >= MAX_EPOCH) {
      report('GROUP_EPOCH_EXHAUSTED');
      return;
    }
    epoch += 1;
    senderKey = null;
    senderKeyEpoch = -1;
    senderKeys.clear();
    receivers.clear();
    ciphers.clear();
    for (const [pendingId, pending] of pendingKeys) {
      if (pending.epoch < epoch) pendingKeys.delete(pendingId);
    }
    emitSas();
    for (const peerId of participants.keys()) {
      flushPendingKeys(peerId);
      deliverSenderKey(peerId);
    }
  }

  function adoptEpoch(nextEpoch) {
    if (!Number.isInteger(nextEpoch) || nextEpoch <= epoch || nextEpoch > MAX_EPOCH) return;
    epoch = nextEpoch;
    senderKey = null;
    senderKeyEpoch = -1;
    senderKeys.clear();
    receivers.clear();
    ciphers.clear();
    for (const [pendingId, pending] of pendingKeys) {
      if (pending.epoch < epoch) pendingKeys.delete(pendingId);
    }
    for (const peerId of participants.keys()) flushPendingKeys(peerId);
  }

  async function join(withVideo = false) {
    if (state !== 'idle') return { ok: false, error: 'already_joined' };
    video = Boolean(withVideo);
    setState('joining');
    const result = await emitGroup('group_join', {
      pub: keyPair.publicKey,
      video,
      transport: TRANSPORT_FRAME,
      mesh: true,
    });
    if (result && result.error) {
      setState('failed', result.error);
      report('GROUP_JOIN_FAILED');
      return { ok: false, error: result.error };
    }
    if (ended) return { ok: false, error: 'ended' };
    setState('joined');
    while (queuedSignals.length > 0) {
      const queued = queuedSignals.shift();
      handleSignal(queued);
    }
    await emitGroup('group_subscribe', { audio: true, video });
    publishParticipants();
    emitSas();
    traceEvent({ traceId, component: 'call', eventType: 'call.group.joined', result: 'ok' });
    return { ok: true };
  }

  async function leave() {
    if (ended) return;
    const wasJoined = state === 'joined' || state === 'joining';
    ended = true;
    participants.clear();
    senderKeys.clear();
    receivers.clear();
    ciphers.clear();
    pendingKeys.clear();
    senderKey = null;
    setState('ended', 'left');
    if (wasJoined) await emitGroup('group_leave', {});
  }

  function sendFrame(kind, plaintext) {
    if (state !== 'joined' || ended) return { ok: false, error: 'not_joined' };
    if (!(plaintext instanceof Uint8Array)) return { ok: false, error: 'bad_plaintext' };
    let sealed;
    try {
      sealed = localCipher(kind).encrypt(plaintext);
    } catch (error) {
      report(error && error.message ? error.message : 'GROUP_FRAME_ENCRYPT_FAILED');
      return { ok: false, error: 'encrypt_failed' };
    }
    const frame = toBase64(sealed);
    emitGroup('group_frame', { epoch, kind, frame }).then((result) => {
      if (result && result.error) report('GROUP_FRAME_SEND_FAILED');
    });
    return { ok: true, epoch, bytes: frame.length };
  }

  function handleSignal(msg) {
    if (!msg || ended) return;
    if (msg.callId !== callId || msg.chatId !== chatId) return;
    if (state === 'joining') {
      queuedSignals.push(msg);
      return;
    }
    const from = msg.from ? String(msg.from) : '';
    if (!from || from === selfId) return;
    if (msg.to && String(msg.to) !== selfId) return;
    const kind = msg.kind;
    const payload = msg.payload;
    if (!payload || typeof payload !== 'object') return;

    if (kind === 'group_join' || kind === 'group_peer') {
      if (state !== 'joined') return;
      if (kind === 'group_peer' && String(msg.to) !== selfId) return;
      const publicKey = decodePublicKey(payload.pub);
      if (!publicKey) {
        report('GROUP_PEER_KEY_INVALID');
        return;
      }
      const existing = participants.get(from);
      if (existing && existing.publicKey !== payload.pub) {
        report('GROUP_KEY_CHANGED');
        return;
      }
      if (kind === 'group_peer' && Number.isInteger(payload.epoch)) {
        adoptEpoch(payload.epoch);
      }
      const isNew = addParticipant(
        from,
        payload.pub,
        payload.video === true,
        payload.transport,
        payload.mesh === true
      );
      flushPendingKeys(from);
      if (isNew) {
        if (kind === 'group_join') sendPeerInfo(from);
        deliverSenderKey(from);
      }
      emitSas();
      return;
    }

    if (kind === 'group_key') {
      if (state !== 'joined') return;
      if (String(payload.to) !== selfId) return;
      if (!Number.isInteger(payload.epoch)) return;
      tryStoredKey(from, payload.epoch, payload.envelope);
      return;
    }

    if (kind === 'group_frame') {
      if (state !== 'joined') return;
      if (!Number.isInteger(payload.epoch) || payload.epoch !== epoch) {
        stats.rejectedFrames += 1;
        return;
      }
      if (payload.kind !== 'audio' && payload.kind !== 'video') return;
      const key = senderKeys.get(from);
      if (!key) {
        stats.rejectedFrames += 1;
        return;
      }
      let bytes;
      try {
        bytes = fromBase64(payload.frame);
      } catch (error) {
        stats.rejectedFrames += 1;
        return;
      }
      const receiverKey = `${from}:${payload.kind}`;
      let receiver = receivers.get(receiverKey);
      if (!receiver) {
        receiver = createGroupFrameReceiver({ key, callId, epoch, senderId: from, kind: payload.kind });
        receivers.set(receiverKey, receiver);
      }
      let plaintext;
      try {
        plaintext = receiver.decrypt(bytes);
      } catch (error) {
        stats.rejectedFrames += 1;
        report(error && error.message ? error.message : 'GROUP_FRAME_INVALID');
        return;
      }
      if (onFrame) onFrame({ from, kind: payload.kind, epoch, plaintext });
      return;
    }

    if (kind === 'group_rtc') {
      if (state !== 'joined') return;
      if (String(payload.to) !== selfId) return;
      if (!RTC_TYPES.has(payload.type)) return;
      if (typeof payload.data !== 'string' || payload.data.length > MAX_RTC_DATA) return;
      let data;
      try {
        data = JSON.parse(payload.data);
      } catch (error) {
        return;
      }
      if (!data || typeof data !== 'object') return;
      if (onRtc) onRtc({ from, type: payload.type, data });
      return;
    }

    if (kind === 'group_leave') {
      if (!participants.has(from)) return;
      participants.delete(from);
      senderKeys.delete(from);
      receivers.delete(`${from}:audio`);
      receivers.delete(`${from}:video`);
      pendingKeys.delete(`${from}:${epoch}`);
      publishParticipants();
      rotateEpoch();
    }
  }

  socket.on('call:group', handleSignal);

  function cleanup() {
    if (typeof socket.off === 'function') {
      socket.off('call:group', handleSignal);
    } else if (typeof socket.removeListener === 'function') {
      socket.removeListener('call:group', handleSignal);
    }
  }

  async function sendRtc(to, type, data) {
    if (state !== 'joined' || ended) return { ok: false, error: 'not_joined' };
    if (!to || !RTC_TYPES.has(type) || !data || typeof data !== 'object') {
      return { ok: false, error: 'bad_payload' };
    }
    let serialized;
    try {
      serialized = JSON.stringify(data);
    } catch (error) {
      return { ok: false, error: 'bad_payload' };
    }
    if (serialized.length > MAX_RTC_DATA) return { ok: false, error: 'bad_payload' };
    const result = await emitGroup('group_rtc', { to: String(to), type, data: serialized }, String(to));
    if (result && result.error) {
      report('GROUP_RTC_SEND_FAILED');
      return { ok: false, error: result.error };
    }
    return { ok: true };
  }

  async function setSubscription(next = {}) {
    if (state !== 'joined' || ended) return { ok: false, error: 'not_joined' };
    const payload = {};
    if (typeof next.audio === 'boolean') payload.audio = next.audio;
    if (typeof next.video === 'boolean') payload.video = next.video;
    if (payload.audio === undefined && payload.video === undefined) {
      return { ok: false, error: 'bad_payload' };
    }
    const result = await emitGroup('group_subscribe', payload);
    return result && result.error ? { ok: false, error: result.error } : { ok: true };
  }

  return {
    join,
    leave,
    sendFrame,
    sendRtc,
    setSubscription,
    handleSignal,
    cleanup,
    getState: () => state,
    getEpoch: () => epoch,
    getParticipants: () => snapshotParticipants(),
    getStats: () => ({ ...stats }),
  };
}
