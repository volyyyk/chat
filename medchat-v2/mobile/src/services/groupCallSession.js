/**
 * Групповой звонок на мобильном клиенте: mesh WebRTC поверх `call:group`.
 *
 * react-native-webrtc не умеет Encoded Transform и MediaRecorder-нарезку, поэтому
 * мобильный клиент объявляет в `group_join`/`group_peer` транспорт `mesh`:
 * медиа идёт напрямую между участниками по DTLS-SRTP, сигналинг (SDP/ICE) —
 * через сервер как непрозрачные строки `group_rtc`. Публичные ключи X25519 из
 * `group_join`/`group_peer` дают общий код сверки SAS по всем mesh-участникам.
 * Инициатор соединения детерминирован: лексикографически меньший userId шлёт
 * offer, второй отвечает answer — «glare» исключён. Участники с транспортом
 * `frame` без признака `mesh: true` (веб без mesh-фолбэка) видны в списке, но
 * WebRTC-соединение с ними не строится. Веб, объявивший `mesh: true`, получает
 * от нас обычное mesh-соединение (SDP/ICE по `group_rtc`) и входит в SAS.
 */
import { generateGroupKeyPair, computeGroupSas } from './groupCallCrypto';
import { base64ToBytes } from './callCrypto';

const ACK_TIMEOUT_MS = 15000;
const MAX_PARTICIPANTS = 16;
const MAX_RTC_DATA = 131072;
const MAX_ORPHAN_RTC = 32;
const PUB_KEY_BYTES = 32;
const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/;
const RTC_TYPES = new Set(['offer', 'answer', 'ice']);
const TRANSPORT_MESH = 'mesh';
const TRANSPORT_FRAME = 'frame';

let cachedWebrtc = null;
function loadWebrtc() {
  if (!cachedWebrtc) {
    // Нативный модуль грузится только в рантайме: jest передаёт свой фейк.
    // eslint-disable-next-line global-require
    cachedWebrtc = require('react-native-webrtc');
  }
  return cachedWebrtc;
}

function decodePublicKey(text) {
  if (typeof text !== 'string' || text.length !== 44 || !BASE64_RE.test(text)) return null;
  try {
    const bytes = base64ToBytes(text);
    return bytes.length === PUB_KEY_BYTES ? text : null;
  } catch (error) {
    return null;
  }
}

function toCandidate(raw, RTCIceCandidate) {
  if (!raw) return raw;
  if (RTCIceCandidate && typeof RTCIceCandidate === 'function' && !(raw instanceof RTCIceCandidate)) {
    try {
      return new RTCIceCandidate(raw);
    } catch (error) {
      return raw;
    }
  }
  return raw;
}

export function createGroupCallSession(options) {
  const {
    socket,
    chatId,
    callId,
    myUserId,
    video = false,
    iceServers = [],
    webrtc,
    onState,
    onParticipants,
    onRemoteStream,
    onSas,
    onError,
  } = options || {};
  if (!socket || typeof socket.emit !== 'function' || typeof socket.on !== 'function') {
    throw new Error('GROUP_SOCKET_INVALID');
  }
  if (!chatId || !callId || !myUserId) throw new Error('GROUP_SESSION_INVALID');
  const rn = webrtc || loadWebrtc();
  const { RTCPeerConnection, mediaDevices, RTCIceCandidate, MediaStream } = rn;

  const selfId = String(myUserId);
  const keyPair = generateGroupKeyPair();

  let state = 'idle';
  let withVideo = Boolean(video);
  let ended = false;
  let localStream = null;
  let sas = '';
  let muted = false;

  const participants = new Map();
  const queuedSignals = [];
  const orphanRtc = new Map();
  let rtcChain = Promise.resolve();

  function report(code) {
    if (onError) onError(code);
  }

  function setState(next, detail) {
    state = next;
    if (onState) onState(next, detail);
  }

  function snapshotParticipants() {
    const list = [{
      userId: selfId,
      publicKey: keyPair.publicKey,
      video: withVideo,
      self: true,
      transport: TRANSPORT_MESH,
      state: 'connected',
    }];
    for (const peer of participants.values()) {
      list.push({
        userId: peer.userId,
        publicKey: peer.publicKey,
        video: peer.video,
        self: false,
        transport: peer.transport,
        meshCapable: peer.meshCapable,
        state: peer.state,
      });
    }
    return list;
  }

  function publishParticipants() {
    if (onParticipants) onParticipants(snapshotParticipants());
  }

  function emitSas() {
    if (!onSas) return;
    try {
      const meshKeys = snapshotParticipants()
        .filter((entry) => entry.transport === TRANSPORT_MESH || entry.meshCapable === true)
        .map((entry) => entry.publicKey);
      sas = computeGroupSas({ callId, epoch: 1, publicKeys: meshKeys });
      onSas(sas, 1);
    } catch (error) {
      report('GROUP_SAS_FAILED');
    }
  }

  function isMeshConnectable(peer) {
    return peer.transport === TRANSPORT_MESH || peer.meshCapable === true;
  }

  function refreshState() {
    if (ended) return;
    if (state !== 'joined' && state !== 'negotiating' && state !== 'connected') return;
    const meshPeers = Array.from(participants.values()).filter(isMeshConnectable);
    if (meshPeers.length === 0) {
      setState('joined');
      return;
    }
    const failed = meshPeers.filter((peer) => peer.state === 'failed').length;
    if (failed === meshPeers.length) {
      setState('failed', 'peer_failed');
      return;
    }
    const connected = meshPeers.filter((peer) => peer.state === 'connected').length;
    if (connected === meshPeers.length) setState('connected');
    else setState('negotiating');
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

  function sendPeerInfo(recipientId) {
    emitGroup('group_peer', {
      pub: keyPair.publicKey,
      video: withVideo,
      epoch: 1,
      transport: TRANSPORT_MESH,
    }, recipientId).then((result) => {
      if (result && result.error) report('GROUP_PEER_SEND_FAILED');
    });
  }

  function sendRtc(to, type, data) {
    if (ended) return;
    emitGroup('group_rtc', { to, type, data: JSON.stringify(data) }, to).then((result) => {
      if (result && result.error) report('GROUP_RTC_SEND_FAILED');
    });
  }

  function stopLocalStream() {
    if (!localStream) return;
    try {
      const tracks = typeof localStream.getTracks === 'function' ? localStream.getTracks() : [];
      for (const track of tracks) {
        if (track && typeof track.stop === 'function') track.stop();
      }
    } catch (error) {
      /* поток уже остановлен */
    }
    localStream = null;
  }

  function upsertParticipant(userId, publicKey, isVideo, transport, meshCapable) {
    const existing = participants.get(userId);
    const normalized = transport === TRANSPORT_MESH ? TRANSPORT_MESH : TRANSPORT_FRAME;
    const normalizedMesh = meshCapable === true;
    if (existing) {
      if (existing.publicKey !== publicKey) {
        report('GROUP_KEY_CHANGED');
        return { peer: null, isNew: false };
      }
      let changed = false;
      if (existing.video !== Boolean(isVideo)) {
        existing.video = Boolean(isVideo);
        changed = true;
      }
      if (existing.transport !== normalized) {
        existing.transport = normalized;
        changed = true;
      }
      if (existing.meshCapable !== normalizedMesh) {
        existing.meshCapable = normalizedMesh;
        changed = true;
      }
      if (changed) {
        publishParticipants();
        emitSas();
      }
      return { peer: existing, isNew: false };
    }
    if (participants.size + 2 > MAX_PARTICIPANTS) {
      report('GROUP_FULL');
      return { peer: null, isNew: false };
    }
    const peer = {
      userId,
      publicKey,
      video: Boolean(isVideo),
      transport: normalized,
      meshCapable: normalizedMesh,
      state: 'new',
      pc: null,
      remoteStream: null,
      pendingIce: [],
    };
    participants.set(userId, peer);
    publishParticipants();
    emitSas();
    return { peer, isNew: true };
  }

  function closePeer(peer) {
    if (!peer || !peer.pc) return;
    try {
      peer.pc.onicecandidate = null;
      peer.pc.ontrack = null;
      peer.pc.onconnectionstatechange = null;
      if ('oniceconnectionstatechange' in peer.pc) peer.pc.oniceconnectionstatechange = null;
      peer.pc.close();
    } catch (error) {
      /* соединение уже закрыто */
    }
    peer.pc = null;
    peer.pendingIce = [];
  }

  function ensurePeerConnection(peer) {
    if (peer.pc || ended || !isMeshConnectable(peer)) return peer.pc;
    if (typeof RTCPeerConnection !== 'function') {
      report('GROUP_WEBRTC_UNAVAILABLE');
      return null;
    }
    const pc = new RTCPeerConnection({ iceServers });
    peer.pc = pc;
    if (localStream && typeof pc.addTrack === 'function') {
      const tracks = typeof localStream.getTracks === 'function' ? localStream.getTracks() : [];
      for (const track of tracks) {
        try {
          pc.addTrack(track, localStream);
        } catch (error) {
          /* трек уже добавлен */
        }
      }
    }
    pc.onicecandidate = (event) => {
      if (!event || !event.candidate || ended || peer.pc !== pc) return;
      const raw = event.candidate;
      const candidate = typeof raw.toJSON === 'function'
        ? raw.toJSON()
        : {
          candidate: raw.candidate,
          sdpMid: raw.sdpMid,
          sdpMLineIndex: raw.sdpMLineIndex,
          usernameFragment: raw.usernameFragment,
        };
      sendRtc(peer.userId, 'ice', { candidate });
    };
    pc.ontrack = (event) => {
      if (ended || peer.pc !== pc || !event) return;
      let stream = null;
      const streams = event.streams;
      if (Array.isArray(streams) && streams.length > 0) stream = streams[0];
      else if (event.stream && typeof event.stream.getTracks === 'function') stream = event.stream;
      else if (typeof MediaStream === 'function' && event.track) {
        try {
          stream = new MediaStream([event.track]);
        } catch (error) {
          stream = null;
        }
      }
      if (!stream) return;
      peer.remoteStream = stream;
      if (onRemoteStream) onRemoteStream(peer.userId, stream);
    };
    const onConnectionState = () => {
      if (peer.pc !== pc || ended) return;
      const next = pc.connectionState || pc.iceConnectionState;
      if (next === 'connected' || next === 'completed') peer.state = 'connected';
      else if (next === 'failed') peer.state = 'failed';
      else if (next === 'disconnected') peer.state = 'disconnected';
      else peer.state = 'connecting';
      publishParticipants();
      refreshState();
    };
    pc.onconnectionstatechange = onConnectionState;
    if ('oniceconnectionstatechange' in pc) pc.oniceconnectionstatechange = onConnectionState;
    return pc;
  }

  async function flushPeerIce(peer) {
    if (!peer.pc || !peer.pc.remoteDescription) return;
    while (peer.pendingIce.length) {
      const candidate = peer.pendingIce.shift();
      try {
        await peer.pc.addIceCandidate(toCandidate(candidate, RTCIceCandidate));
      } catch (error) {
        /* устаревший кандидат */
      }
    }
  }

  async function initiateTo(peer) {
    if (ended || !isMeshConnectable(peer)) return;
    const pc = ensurePeerConnection(peer);
    if (!pc) return;
    peer.state = 'connecting';
    publishParticipants();
    try {
      const offer = await pc.createOffer();
      if (ended || peer.pc !== pc) return;
      await pc.setLocalDescription(offer);
      const desc = pc.localDescription || offer;
      sendRtc(peer.userId, 'offer', { sdp: { type: desc.type || 'offer', sdp: desc.sdp } });
    } catch (error) {
      report('GROUP_OFFER_FAILED');
    }
  }

  async function handleRtc(peer, type, data) {
    if (ended || !peer || !isMeshConnectable(peer) || !data || typeof data !== 'object') return;
    if (type === 'offer') {
      const pc = ensurePeerConnection(peer);
      if (!pc) return;
      try {
        await pc.setRemoteDescription(data.sdp || data);
        await flushPeerIce(peer);
        const answer = await pc.createAnswer();
        if (ended || peer.pc !== pc) return;
        await pc.setLocalDescription(answer);
        const desc = pc.localDescription || answer;
        sendRtc(peer.userId, 'answer', { sdp: { type: desc.type || 'answer', sdp: desc.sdp } });
      } catch (error) {
        report('GROUP_ANSWER_FAILED');
      }
      return;
    }
    if (type === 'answer') {
      const pc = peer.pc || ensurePeerConnection(peer);
      if (!pc) return;
      try {
        await pc.setRemoteDescription(data.sdp || data);
        await flushPeerIce(peer);
      } catch (error) {
        report('GROUP_ANSWER_INVALID');
      }
      return;
    }
    if (type === 'ice') {
      const candidate = data.candidate;
      if (!candidate) return;
      if (peer.pc && peer.pc.remoteDescription) {
        try {
          await peer.pc.addIceCandidate(toCandidate(candidate, RTCIceCandidate));
        } catch (error) {
          /* устаревший кандидат */
        }
      } else {
        peer.pendingIce.push(candidate);
      }
    }
  }

  function flushOrphanRtc(peer) {
    const pending = orphanRtc.get(peer.userId);
    if (!pending || pending.length === 0) return;
    orphanRtc.delete(peer.userId);
    for (const item of pending) {
      rtcChain = rtcChain
        .then(() => handleRtc(peer, item.type, item.data))
        .catch(() => {});
    }
  }

  function maybeConnect(peer) {
    if (ended || !peer || !isMeshConnectable(peer)) return;
    if (selfId < peer.userId && !peer.pc) initiateTo(peer);
  }

  function handleSignal(msg) {
    if (!msg || ended) return;
    if (String(msg.chatId) !== String(chatId) || msg.callId !== callId) return;
    const from = msg.from ? String(msg.from) : '';
    if (!from || from === selfId) return;
    if (state === 'joining') {
      queuedSignals.push(msg);
      return;
    }
    if (state !== 'joined' && state !== 'negotiating' && state !== 'connected') return;
    if (msg.to && String(msg.to) !== selfId) return;
    const { kind, payload } = msg;
    if (!payload || typeof payload !== 'object') return;

    if (kind === 'group_join' || kind === 'group_peer') {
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
      const transport = payload.transport === TRANSPORT_MESH ? TRANSPORT_MESH : TRANSPORT_FRAME;
      const { peer } = upsertParticipant(
        from,
        publicKey,
        payload.video === true,
        transport,
        payload.mesh === true
      );
      if (kind === 'group_join') sendPeerInfo(from);
      if (!peer) return;
      flushOrphanRtc(peer);
      maybeConnect(peer);
      return;
    }

    if (kind === 'group_rtc') {
      if (String(payload.to || msg.to) !== selfId) return;
      if (!RTC_TYPES.has(payload.type)) return;
      if (typeof payload.data !== 'string' || payload.data.length > MAX_RTC_DATA) return;
      let data;
      try {
        data = JSON.parse(payload.data);
      } catch (error) {
        return;
      }
      const peer = participants.get(from);
      if (!peer) {
        const list = orphanRtc.get(from) || [];
        if (list.length < MAX_ORPHAN_RTC) list.push({ type: payload.type, data });
        orphanRtc.set(from, list);
        return;
      }
      rtcChain = rtcChain
        .then(() => handleRtc(peer, payload.type, data))
        .catch(() => {});
      return;
    }

    if (kind === 'group_leave') {
      const peer = participants.get(from);
      if (!peer) return;
      closePeer(peer);
      participants.delete(from);
      orphanRtc.delete(from);
      publishParticipants();
      emitSas();
      refreshState();
    }
  }

  socket.on('call:group', handleSignal);

  function cleanup() {
    if (typeof socket.off === 'function') socket.off('call:group', handleSignal);
    else if (typeof socket.removeListener === 'function') socket.removeListener('call:group', handleSignal);
  }

  async function join() {
    if (state !== 'idle') return { ok: false, error: 'already_joined' };
    setState('joining');
    if (mediaDevices && typeof mediaDevices.getUserMedia === 'function') {
      try {
        localStream = await mediaDevices.getUserMedia({ audio: true, video: withVideo });
      } catch (error) {
        setState('failed', 'media_failed');
        report('GROUP_MEDIA_FAILED');
        return { ok: false, error: 'media_failed' };
      }
    }
    const result = await emitGroup('group_join', {
      pub: keyPair.publicKey,
      video: withVideo,
      transport: TRANSPORT_MESH,
    });
    if (result && result.error) {
      setState('failed', result.error);
      report('GROUP_JOIN_FAILED');
      stopLocalStream();
      return { ok: false, error: result.error };
    }
    if (ended) return { ok: false, error: 'ended' };
    setState('joined');
    while (queuedSignals.length > 0) handleSignal(queuedSignals.shift());
    publishParticipants();
    emitSas();
    return { ok: true };
  }

  async function leave() {
    if (ended) return;
    const wasJoined = state === 'joined' || state === 'negotiating' || state === 'connected';
    ended = true;
    for (const peer of participants.values()) closePeer(peer);
    participants.clear();
    orphanRtc.clear();
    queuedSignals.length = 0;
    stopLocalStream();
    setState('ended', 'left');
    cleanup();
    if (wasJoined) await emitGroup('group_leave', {});
  }

  function setMuted(next) {
    muted = Boolean(next);
    if (!localStream) return;
    const tracks = typeof localStream.getAudioTracks === 'function'
      ? localStream.getAudioTracks()
      : [];
    for (const track of tracks) track.enabled = !muted;
  }

  function setVideoEnabled(next) {
    withVideo = Boolean(next);
    if (!localStream) return;
    const tracks = typeof localStream.getVideoTracks === 'function'
      ? localStream.getVideoTracks()
      : [];
    for (const track of tracks) track.enabled = withVideo;
    publishParticipants();
  }

  return {
    callId,
    chatId,
    publicKey: keyPair.publicKey,
    join,
    leave,
    handleSignal,
    cleanup,
    setMuted,
    setVideoEnabled,
    get state() {
      return state;
    },
    get sas() {
      return sas;
    },
    get muted() {
      return muted;
    },
    get localStream() {
      return localStream;
    },
    get participants() {
      return snapshotParticipants();
    },
  };
}
