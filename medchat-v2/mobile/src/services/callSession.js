/**
 * 1:1 WebRTC-звонок на мобильном клиенте (react-native-webrtc).
 *
 * Сигналинг (SDP + публичные ключи X25519 + ICE) идёт через сокет чата тем же
 * протоколом, что и веб: `call:signal` с видами invite/accept/ice/decline/hangup.
 * react-native-webrtc не умеет Encoded Transform (покадровое шифрование), поэтому
 * мобильный клиент объявляет `e2ee: false`: веб-собеседник переключается на
 * DTLS-SRTP, а код сверки SAS выводится из тех же ключей X25519/HKDF.
 */
import {
  generateCallKeyPair,
  deriveCallSession,
} from './callCrypto';

const SIGNAL_TIMEOUT_MS = 15000;

let cachedWebrtc = null;
function loadWebrtc() {
  if (!cachedWebrtc) {
    // Загружаем нативный модуль только в рантайме, чтобы jest-тесты могли
    // передать свой фейковый webrtc и не тянуть нативные объекты.
    // eslint-disable-next-line global-require
    cachedWebrtc = require('react-native-webrtc');
  }
  return cachedWebrtc;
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
    webrtc,
    onState,
    onRemoteStream,
    onSas,
    onError,
  } = options;
  const rn = webrtc || loadWebrtc();
  const { RTCPeerConnection, mediaDevices, RTCIceCandidate } = rn;
  const keyPair = generateCallKeyPair();
  let state = 'idle';
  let pc = null;
  let localStream = null;
  let sas = '';
  let ended = false;
  const pendingIce = [];

  function emitState(next, detail) {
    state = next;
    if (onState) onState(next, detail);
  }

  function fail(code, message) {
    if (ended) return;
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
    sas = derived.sas;
    if (onSas) onSas(sas);
  }

  async function flushIce() {
    while (pendingIce.length) {
      const candidate = pendingIce.shift();
      try {
        await pc.addIceCandidate(toIceCandidate(candidate));
      } catch {
        /* устаревший кандидат после завершения */
      }
    }
  }

  function toIceCandidate(candidate) {
    if (!candidate) return candidate;
    if (RTCIceCandidate && typeof RTCIceCandidate === 'function' && !(candidate instanceof RTCIceCandidate)) {
      try {
        return new RTCIceCandidate(candidate);
      } catch {
        return candidate;
      }
    }
    return candidate;
  }

  function bindPeerConnection() {
    pc.onicecandidate = (event) => {
      if (!event || !event.candidate || ended) return;
      const raw = event.candidate;
      const candidate = typeof raw.toJSON === 'function' ? raw.toJSON() : raw;
      emitSignal('ice', { candidate }).catch(() => {});
    };
    pc.ontrack = (event) => {
      if (!event) return;
      let stream = event.streams && event.streams[0];
      if (!stream && event.track && typeof rn.MediaStream === 'function') {
        try {
          stream = new rn.MediaStream([event.track]);
        } catch {
          stream = null;
        }
      }
      if (stream && onRemoteStream) onRemoteStream(stream);
    };
    const onStateChange = () => {
      if (ended || !pc) return;
      const connection = pc.connectionState;
      if (connection === 'connected') {
        emitState('connected', 'transport');
      } else if (connection === 'failed' || connection === 'closed') {
        if (connection === 'failed') fail('CALL_CONNECTION_FAILED', 'Соединение звонка не установлено');
      } else if (connection === 'disconnected') {
        emitState('reconnecting');
      }
    };
    pc.onconnectionstatechange = onStateChange;
    if (!('onconnectionstatechange' in pc)) {
      pc.oniceconnectionstatechange = () => {
        if (pc && pc.iceConnectionState === 'connected') emitState('connected', 'transport');
        else if (pc && pc.iceConnectionState === 'failed') fail('CALL_CONNECTION_FAILED', 'Соединение звонка не установлено');
      };
    }
  }

  async function setupMediaAndPeerConnection() {
    if (!mediaDevices || typeof mediaDevices.getUserMedia !== 'function') {
      const error = new Error('Камера и микрофон недоступны на устройстве');
      error.code = 'CALL_MEDIA_UNAVAILABLE';
      throw error;
    }
    localStream = await mediaDevices.getUserMedia({ audio: true, video: Boolean(video) });
    pc = new RTCPeerConnection({ iceServers });
    bindPeerConnection();
    for (const track of localStream.getTracks()) {
      pc.addTrack(track, localStream);
    }
  }

  async function start() {
    try {
      await setupMediaAndPeerConnection();
      emitState('calling');
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      await emitSignal('invite', {
        sdp: pc.localDescription.sdp,
        pub: keyPair.publicKey,
        video: Boolean(video),
        e2ee: false,
      });
    } catch (error) {
      fail(error.code || (error && error.name === 'NotAllowedError' ? 'CALL_PERMISSION_DENIED' : 'CALL_START_FAILED'), error.message);
    }
  }

  async function acceptInvite(invitePayload) {
    try {
      applyPeerKey(invitePayload.pub);
      await setupMediaAndPeerConnection();
      await pc.setRemoteDescription({ type: 'offer', sdp: invitePayload.sdp });
      await flushIce();
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      await emitSignal('accept', {
        sdp: pc.localDescription.sdp,
        pub: keyPair.publicKey,
        e2ee: false,
      });
      emitState('negotiating');
    } catch (error) {
      fail(error.code || (error && error.name === 'NotAllowedError' ? 'CALL_PERMISSION_DENIED' : 'CALL_ACCEPT_FAILED'), error.message);
    }
  }

  async function handleAccept(payload) {
    try {
      applyPeerKey(payload.pub);
      await pc.setRemoteDescription({ type: 'answer', sdp: payload.sdp });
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
        pc.addIceCandidate(toIceCandidate(candidate)).catch(() => {});
      } else {
        pendingIce.push(candidate);
      }
    } else if (msg.kind === 'accept' && role === 'caller' && state === 'calling') {
      handleAccept(msg.payload);
    } else if (msg.kind === 'decline' || msg.kind === 'hangup') {
      if (ended) return;
      emitState('ended', msg.kind);
      close(false);
    }
  }

  function hangup() {
    if (ended) return;
    emitSignal('hangup', {}).catch(() => {});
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
    close,
    setMuted,
    setVideoEnabled,
    get state() {
      return state;
    },
    get localStream() {
      return localStream;
    },
    get sas() {
      return sas;
    },
    get e2eeActive() {
      return false;
    },
    get transportOnly() {
      return true;
    },
  };
}
