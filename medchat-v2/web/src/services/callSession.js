/**
 * 1:1 WebRTC-звонок с прикладным E2EE медиа.
 *
 * Сигналинг (SDP + публичные ключи X25519 + ICE) идёт через сокет чата и
 * сервером не хранится. RTP-кадры шифруются AES-256-GCM в Encoded Transform
 * до DTLS-SRTP; если браузер не поддерживает Encoded Transform, звонок не
 * начинается — обычной незашифрованной медиа-сессии не бывает.
 */
import { generateCallKeyPair, deriveCallSession, createFrameCipher } from './callCrypto.js';
import { createTraceId, traceEvent } from './trace.js';

const SIGNAL_TIMEOUT_MS = 15000;

export function detectE2eeSupport(scope = globalThis) {
  const senderProto = scope.RTCRtpSender && scope.RTCRtpSender.prototype;
  const receiverProto = scope.RTCRtpReceiver && scope.RTCRtpReceiver.prototype;
  return Boolean(
    scope.RTCPeerConnection &&
      senderProto &&
      receiverProto &&
      typeof senderProto.createEncodedStreams === 'function' &&
      typeof receiverProto.createEncodedStreams === 'function'
  );
}

export function encryptFrameData(cipher, frame) {
  const plain = new Uint8Array(frame.data);
  const sealed = cipher.encrypt(plain);
  frame.data = sealed.buffer.slice(sealed.byteOffset, sealed.byteOffset + sealed.byteLength);
  return frame;
}

export function decryptFrameData(cipher, frame) {
  const sealed = new Uint8Array(frame.data);
  const plain = cipher.decrypt(sealed);
  frame.data = plain.buffer.slice(plain.byteOffset, plain.byteOffset + plain.byteLength);
  return frame;
}

function attachEncodedTransform(streams, transformFn, scope = globalThis) {
  const Transformer = scope.TransformStream || globalThis.TransformStream;
  const transformer = new Transformer({ transform: transformFn });
  streams.readable
    .pipeThrough(transformer)
    .pipeTo(streams.writable)
    .catch(() => {
      /* поток закрыт при завершении звонка */
    });
}

export function attachSendTransform(sender, cipher, scope = globalThis) {
  if (!sender || typeof sender.createEncodedStreams !== 'function') {
    const error = new Error('Браузер не поддерживает E2EE медиа (Encoded Transform)');
    error.code = 'CALL_E2EE_UNSUPPORTED';
    throw error;
  }
  const streams = sender.createEncodedStreams();
  attachEncodedTransform(
    streams,
    (frame, controller) => {
      controller.enqueue(encryptFrameData(cipher, frame));
    },
    scope
  );
}

export function attachReceiveTransform(receiver, cipher, scope = globalThis) {
  if (!receiver || typeof receiver.createEncodedStreams !== 'function') {
    const error = new Error('Браузер не поддерживает E2EE медиа (Encoded Transform)');
    error.code = 'CALL_E2EE_UNSUPPORTED';
    throw error;
  }
  const streams = receiver.createEncodedStreams();
  attachEncodedTransform(
    streams,
    (frame, controller) => {
      if (frame && frame.data) {
        try {
          decryptFrameData(cipher, frame);
        } catch {
          return;
        }
      }
      controller.enqueue(frame);
    },
    scope
  );
}

export function createCallSession(options) {
  const {
    socket,
    chatId,
    callId,
    myUserId,
    peerId,
    video = false,
    role,
    iceServers = [],
    scope = globalThis,
    onState,
    onRemoteStream,
    onSas,
    onError,
  } = options;
  const traceId = createTraceId('call');
  const keyPair = generateCallKeyPair();
  let state = 'idle';
  let pc = null;
  let localStream = null;
  let sendKeys = null;
  let recvKeys = null;
  let sas = '';
  let ended = false;
  let e2eeReady = false;
  // Собеседник без Encoded Transform (мобильный клиент): медиа идёт под
  // DTLS-SRTP и ключом SAS, но без покадрового шифрования на уровне кадров.
  let transportOnly = false;
  const senders = [];
  const transformedSenders = new WeakSet();
  const transformedReceivers = new WeakSet();
  const pendingIce = [];

  function emitState(next, detail) {
    state = next;
    if (onState) onState(next, detail);
  }

  function fail(code, message) {
    if (ended) return;
    traceEvent({ traceId, component: 'call', eventType: 'call.failed', result: 'error', errorCode: code });
    emitState('failed', code);
    const error = new Error(message || code);
    error.code = code;
    if (onError) onError(error);
    close(false);
  }

  function emitSignal(kind, payload) {
    return new Promise((resolve, reject) => {
      if (!socket) {
        reject(new Error('CALL_SOCKET_UNAVAILABLE'));
        return;
      }
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(new Error('CALL_SIGNAL_TIMEOUT'));
      }, SIGNAL_TIMEOUT_MS);
      socket.emit('call:signal', { chatId, callId, to: peerId, kind, payload }, (ack) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (ack && ack.error) reject(new Error('CALL_SIGNAL_' + String(ack.error).toUpperCase()));
        else resolve(ack);
      });
    });
  }

  function applyPeerKey(peerPublicKey) {
    const derived = deriveCallSession({
      callId,
      role,
      mySecretKey: keyPair.secretKey,
      peerPublicKey,
    });
    sendKeys = derived.sendKeys;
    recvKeys = derived.recvKeys;
    sas = derived.sas;
    if (onSas) onSas(sas);
  }

  function attachTransforms() {
    for (const entry of senders) {
      if (transformedSenders.has(entry.sender)) continue;
      const key = sendKeys && sendKeys[entry.kind];
      if (!key) throw new Error('CALL_KEY_MISSING');
      const cipher = createFrameCipher({ key, callId, kind: entry.kind });
      attachSendTransform(entry.sender, cipher, scope);
      transformedSenders.add(entry.sender);
    }
    for (const receiver of pc.getReceivers()) {
      if (transformedReceivers.has(receiver)) continue;
      const kind = receiver.track && receiver.track.kind === 'video' ? 'video' : 'audio';
      const key = recvKeys && recvKeys[kind];
      if (!key) continue;
      const cipher = createFrameCipher({ key, callId, kind });
      attachReceiveTransform(receiver, cipher, scope);
      transformedReceivers.add(receiver);
    }
    e2eeReady = senders.length > 0 && pc.getReceivers().every((receiver) => transformedReceivers.has(receiver));
  }

  async function flushIce() {
    while (pendingIce.length) {
      const candidate = pendingIce.shift();
      try {
        await pc.addIceCandidate(candidate);
      } catch {
        /* устаревший кандидат после завершения */
      }
    }
  }

  function bindPeerConnection() {
    pc.onicecandidate = (event) => {
      if (!event.candidate || ended) return;
      const candidate = typeof event.candidate.toJSON === 'function' ? event.candidate.toJSON() : event.candidate;
      emitSignal('ice', { candidate }).catch(() => {});
    };
    pc.ontrack = (event) => {
      const stream = event.streams && event.streams[0];
      if (stream && onRemoteStream) onRemoteStream(stream);
    };
    pc.onconnectionstatechange = () => {
      if (ended || !pc) return;
      const connection = pc.connectionState;
      if (connection === 'connected') {
        if (!e2eeReady && !transportOnly) {
          fail('CALL_E2EE_NOT_ACTIVE', 'Медиа не зашифровано сквозным ключом');
          return;
        }
        emitState('connected', transportOnly ? 'transport' : 'e2ee');
        traceEvent({ traceId, component: 'call', eventType: 'call.connected', result: 'ok' });
      } else if (connection === 'failed') {
        fail('CALL_CONNECTION_FAILED', 'Соединение звонка не установлено');
      } else if (connection === 'disconnected') {
        emitState('reconnecting');
      }
    };
  }

  async function setupMediaAndPeerConnection() {
    if (!transportOnly && !detectE2eeSupport(scope)) {
      const error = new Error('Браузер не поддерживает сквозное шифрование медиа (Encoded Transform)');
      error.code = 'CALL_E2EE_UNSUPPORTED';
      throw error;
    }
    const mediaDevices = scope.navigator && scope.navigator.mediaDevices;
    if (!mediaDevices || typeof mediaDevices.getUserMedia !== 'function') {
      const error = new Error('Камера и микрофон недоступны в этом браузере');
      error.code = 'CALL_MEDIA_UNAVAILABLE';
      throw error;
    }
    localStream = await mediaDevices.getUserMedia({ audio: true, video: Boolean(video) });
    pc = new scope.RTCPeerConnection({ iceServers });
    bindPeerConnection();
    for (const track of localStream.getTracks()) {
      const sender = pc.addTrack(track, localStream);
      const kind = track.kind === 'video' ? 'video' : 'audio';
      senders.push({ sender, kind });
    }
  }

  async function start() {
    traceEvent({ traceId, component: 'call', eventType: 'call.started', result: 'ok' });
    try {
      await setupMediaAndPeerConnection();
      emitState('calling');
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      await emitSignal('invite', {
        sdp: pc.localDescription.sdp,
        pub: keyPair.publicKey,
        video: Boolean(video),
        e2ee: true,
      });
    } catch (error) {
      fail(error.code || 'CALL_START_FAILED', error.message);
    }
  }

  async function acceptInvite(invitePayload) {
    traceEvent({ traceId, component: 'call', eventType: 'call.accepted', result: 'ok' });
    try {
      transportOnly = invitePayload.e2ee === false;
      applyPeerKey(invitePayload.pub);
      await setupMediaAndPeerConnection();
      await pc.setRemoteDescription({ type: 'offer', sdp: invitePayload.sdp });
      if (!transportOnly) attachTransforms();
      await flushIce();
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      await emitSignal('accept', {
        sdp: pc.localDescription.sdp,
        pub: keyPair.publicKey,
        e2ee: !transportOnly,
      });
    } catch (error) {
      fail(error.code || 'CALL_ACCEPT_FAILED', error.message);
    }
  }

  async function handleAccept(payload) {
    try {
      if (payload.e2ee === false) transportOnly = true;
      applyPeerKey(payload.pub);
      await pc.setRemoteDescription({ type: 'answer', sdp: payload.sdp });
      if (!transportOnly) attachTransforms();
      await flushIce();
      emitState('negotiating');
    } catch (error) {
      fail(error.code || 'CALL_NEGOTIATION_FAILED', error.message);
    }
  }

  function handleSignal(msg) {
    if (!msg || msg.callId !== callId || ended) return;
    if (String(msg.from) !== String(peerId)) return;
    if (msg.to && String(msg.to) !== String(myUserId)) return;
    if (msg.kind === 'ice') {
      const candidate = msg.payload && msg.payload.candidate;
      if (!candidate) return;
      if (pc && pc.remoteDescription) {
        pc.addIceCandidate(candidate).catch(() => {});
      } else {
        pendingIce.push(candidate);
      }
    } else if (msg.kind === 'accept' && role === 'caller' && state === 'calling') {
      handleAccept(msg.payload);
    } else if (msg.kind === 'decline' || msg.kind === 'hangup') {
      if (ended) return;
      traceEvent({ traceId, component: 'call', eventType: 'call.ended', result: 'ok' });
      emitState('ended', msg.kind);
      close(false);
    }
  }

  function hangup() {
    if (ended) return;
    emitSignal('hangup', {}).catch(() => {});
    traceEvent({ traceId, component: 'call', eventType: 'call.ended', result: 'ok' });
    emitState('ended', 'local');
    close(false);
  }

  function decline() {
    if (ended) return;
    emitSignal('decline', {}).catch(() => {});
    emitState('ended', 'declined');
    close(false);
  }

  function setMuted(muted) {
    if (!localStream) return;
    for (const track of localStream.getAudioTracks()) track.enabled = !muted;
  }

  function setVideoEnabled(enabled) {
    if (!localStream) return;
    for (const track of localStream.getVideoTracks()) track.enabled = Boolean(enabled);
  }

  function close(sendHangup = true) {
    if (ended) return;
    ended = true;
    if (sendHangup && pc) emitSignal('hangup', {}).catch(() => {});
    if (socket) socket.off('call:signal', handleSignal);
    if (localStream) {
      for (const track of localStream.getTracks()) {
        try {
          track.stop();
        } catch {
          /* трек уже остановлен */
        }
      }
    }
    if (pc) {
      try {
        pc.close();
      } catch {
        /* соединение уже закрыто */
      }
    }
    if (state !== 'ended' && state !== 'failed') emitState('ended', 'closed');
  }

  if (socket) socket.on('call:signal', handleSignal);

  return {
    callId,
    role,
    publicKey: keyPair.publicKey,
    start,
    acceptInvite,
    handleSignal,
    hangup,
    decline,
    setMuted,
    setVideoEnabled,
    close,
    get sas() {
      return sas;
    },
    get state() {
      return state;
    },
    get e2eeActive() {
      return e2eeReady;
    },
    get transportOnly() {
      return transportOnly;
    },
  };
}
