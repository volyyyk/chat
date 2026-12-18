/**
 * Mesh WebRTC-фолбэк для группового звонка в вебе.
 *
 * Веб-веб участники остаются на frame-level E2EE (`groupCallSession`), а к
 * участникам с транспортом `mesh` (мобильные клиенты, у которых нет Encoded
 * Transform) веб поднимает обычные RTCPeerConnection: звук идёт по DTLS-SRTP,
 * сигнализация SDP/ICE — через `group_rtc`. Инициатор — участник с меньшим
 * строковым id, поэтому обе стороны создают ровно одно соединение на пару.
 */
import { createTraceId, traceEvent } from './trace.js';

const MAX_ORPHAN_SIGNALS = 32;
const RTC_TYPES = new Set(['offer', 'answer', 'ice']);

function defaultScope() {
  return typeof globalThis !== 'undefined' ? globalThis : {};
}

export function isGroupMeshSupported(scope = defaultScope()) {
  return Boolean(
    scope &&
      typeof scope.RTCPeerConnection === 'function' &&
      scope.navigator &&
      scope.navigator.mediaDevices &&
      typeof scope.navigator.mediaDevices.getUserMedia === 'function'
  );
}

export function createGroupCallMesh({
  session,
  myUserId,
  scope = defaultScope(),
  iceServers = [],
  onRemoteStream,
  onRemoteCount,
  onPeerState,
  onError,
} = {}) {
  if (!session) throw new Error('GROUP_MESH_SESSION_INVALID');
  const selfId = String(myUserId || '');
  if (!selfId) throw new Error('GROUP_MESH_SESSION_INVALID');

  const traceId = createTraceId('gcall');
  const peers = new Map();
  const orphanSignals = new Map();
  let localStream = null;
  let stopped = false;
  let remoteCount = 0;

  function report(code) {
    traceEvent({
      traceId,
      component: 'call',
      eventType: 'call.group.mesh_error',
      result: 'error',
      errorCode: code,
    });
    if (onError) onError(code);
  }

  function rtcCtor() {
    return scope.RTCPeerConnection || (typeof globalThis !== 'undefined' ? globalThis.RTCPeerConnection : null);
  }

  function updateRemoteCount() {
    let count = 0;
    for (const peer of peers.values()) {
      if (peer.remoteStream) count += 1;
    }
    if (count === remoteCount) return;
    remoteCount = count;
    if (onRemoteCount) onRemoteCount(count);
  }

  function detachAudio(peer) {
    if (peer.audioEl) {
      try {
        peer.audioEl.srcObject = null;
        if (peer.audioEl.parentNode) peer.audioEl.parentNode.removeChild(peer.audioEl);
      } catch (error) {
        /* ignore */
      }
      peer.audioEl = null;
    }
    peer.remoteStream = null;
  }

  function attachRemoteStream(peerId, stream) {
    const peer = peers.get(peerId);
    if (!peer || !stream) return;
    peer.remoteStream = stream;
    const doc = scope.document;
    if (doc && typeof doc.createElement === 'function' && doc.body) {
      if (peer.audioEl) {
        try {
          peer.audioEl.srcObject = null;
          if (peer.audioEl.parentNode) peer.audioEl.parentNode.removeChild(peer.audioEl);
        } catch (error) {
          /* ignore */
        }
      }
      const audioEl = doc.createElement('audio');
      audioEl.autoplay = true;
      audioEl.playsInline = true;
      audioEl.setAttribute('data-loomed-group-peer', peerId);
      audioEl.srcObject = stream;
      doc.body.appendChild(audioEl);
      if (typeof audioEl.play === 'function') {
        try {
          const played = audioEl.play();
          if (played && typeof played.catch === 'function') played.catch(() => {});
        } catch (error) {
          /* ignore */
        }
      }
      peer.audioEl = audioEl;
    }
    updateRemoteCount();
    if (onRemoteStream) onRemoteStream(peerId, stream);
  }

  function sendRtc(peerId, type, data) {
    const result = session.sendRtc(peerId, type, data);
    if (result && typeof result.catch === 'function') {
      result.catch(() => report('GROUP_RTC_SEND_FAILED'));
    }
  }

  function sendIce(peerId, candidate) {
    if (!candidate) return;
    let payload;
    try {
      payload = candidate.toJSON ? candidate.toJSON() : candidate;
    } catch (error) {
      return;
    }
    if (!payload || !payload.candidate) return;
    sendRtc(peerId, 'ice', { candidate: payload });
  }

  async function flushIce(peer) {
    if (!peer.pc || !peer.pc.remoteDescription) return;
    while (peer.pendingIce.length > 0) {
      const candidate = peer.pendingIce.shift();
      try {
        await peer.pc.addIceCandidate(candidate);
      } catch (error) {
        /* stale candidate is not fatal */
      }
    }
  }

  function createPeer(peerId) {
    const Ctor = rtcCtor();
    if (typeof Ctor !== 'function') {
      report('GROUP_MESH_UNSUPPORTED');
      return null;
    }
    const pc = new Ctor({ iceServers });
    const peer = {
      peerId,
      pc,
      pendingSignals: [],
      pendingIce: [],
      remoteStream: null,
      audioEl: null,
      state: 'new',
      answered: false,
      offered: false,
    };
    peers.set(peerId, peer);

    if (localStream && typeof pc.addTrack === 'function') {
      for (const track of localStream.getTracks()) pc.addTrack(track, localStream);
    }

    if ('onicecandidate' in pc || typeof pc.addEventListener === 'function') {
      pc.onicecandidate = (event) => {
        if (event && event.candidate) sendIce(peerId, event.candidate);
      };
    }
    pc.ontrack = (event) => {
      const stream =
        event && event.streams && event.streams[0]
          ? event.streams[0]
          : scope.MediaStream
            ? new scope.MediaStream([event.track])
            : null;
      if (stream) attachRemoteStream(peerId, stream);
    };
    pc.onconnectionstatechange = () => {
      const state = pc.connectionState || 'unknown';
      peer.state = state;
      if (onPeerState) onPeerState(peerId, state);
      if (state === 'failed' && peerId) report('GROUP_MESH_CONNECTION_FAILED');
    };
    return peer;
  }

  function closePeer(peerId) {
    const peer = peers.get(peerId);
    if (!peer) return;
    peers.delete(peerId);
    detachAudio(peer);
    try {
      if (peer.pc && typeof peer.pc.close === 'function') peer.pc.close();
    } catch (error) {
      /* ignore */
    }
    updateRemoteCount();
  }

  async function sendOffer(peer) {
    if (stopped || peer.offered) return;
    peer.offered = true;
    try {
      const offer = await peer.pc.createOffer();
      await peer.pc.setLocalDescription(offer);
      const local = peer.pc.localDescription || offer;
      sendRtc(peer.peerId, 'offer', { sdp: { type: local.type || 'offer', sdp: local.sdp } });
    } catch (error) {
      peer.offered = false;
      report('GROUP_MESH_OFFER_FAILED');
    }
  }

  async function processSignal(peer, signal) {
    if (stopped || !RTC_TYPES.has(signal.type)) return;
    const { pc } = peer;
    if (signal.type === 'offer') {
      try {
        await pc.setRemoteDescription(signal.data.sdp || signal.data);
        await flushIce(peer);
        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        const local = pc.localDescription || answer;
        sendRtc(peer.peerId, 'answer', { sdp: { type: local.type || 'answer', sdp: local.sdp } });
      } catch (error) {
        report('GROUP_MESH_ANSWER_FAILED');
      }
      return;
    }
    if (signal.type === 'answer') {
      try {
        await pc.setRemoteDescription(signal.data.sdp || signal.data);
        await flushIce(peer);
      } catch (error) {
        report('GROUP_MESH_ANSWER_FAILED');
      }
      return;
    }
    if (signal.type === 'ice') {
      const candidate = signal.data.candidate;
      if (!candidate) return;
      if (pc.remoteDescription) {
        try {
          await pc.addIceCandidate(candidate);
        } catch (error) {
          /* ignore */
        }
      } else {
        peer.pendingIce.push(candidate);
      }
    }
  }

  async function drainPending(peer) {
    while (peer.pendingSignals.length > 0) {
      const next = peer.pendingSignals.shift();
      await processSignal(peer, next);
    }
  }

  function ensurePeer(peerId) {
    let peer = peers.get(peerId);
    if (peer) return peer;
    peer = createPeer(peerId);
    if (!peer) return null;
    return peer;
  }

  function setLocalStream(stream) {
    if (stopped) return;
    localStream = stream || null;
    for (const peer of peers.values()) {
      if (localStream && typeof peer.pc.addTrack === 'function') {
        const existing = typeof peer.pc.getSenders === 'function' ? peer.pc.getSenders() : [];
        for (const track of localStream.getTracks()) {
          const already = existing.some && existing.some((sender) => sender.track === track);
          if (!already) peer.pc.addTrack(track, localStream);
        }
      }
      if (peer.initiator && localStream && !peer.offered) {
        sendOffer(peer);
      }
      drainPending(peer);
    }
  }

  function setParticipants(list) {
    if (stopped) return;
    const active = new Set();
    for (const entry of Array.isArray(list) ? list : []) {
      if (!entry || entry.self) continue;
      const peerId = String(entry.userId || '');
      if (!peerId) continue;
      if (entry.transport !== 'mesh') continue;
      active.add(peerId);
      const peer = ensurePeer(peerId);
      if (!peer) continue;
      peer.initiator = selfId < peerId;
      const orphans = orphanSignals.get(peerId);
      if (orphans && orphans.length > 0) {
        orphanSignals.delete(peerId);
        peer.pendingSignals.push(...orphans);
      }
      if (peer.initiator && localStream && !peer.offered) {
        sendOffer(peer);
      }
      drainPending(peer);
    }
    for (const peerId of [...peers.keys()]) {
      if (!active.has(peerId)) closePeer(peerId);
    }
  }

  function handleRtc({ from, type, data } = {}) {
    if (stopped || !from) return;
    const peerId = String(from);
    if (peerId === selfId) return;
    if (!RTC_TYPES.has(type) || !data || typeof data !== 'object') return;
    const signal = { type, data };
    let peer = peers.get(peerId);
    if (!peer) {
      if (type === 'offer') {
        peer = createPeer(peerId);
        if (!peer) return;
        peer.initiator = false;
        const orphans = orphanSignals.get(peerId);
        if (orphans && orphans.length > 0) {
          orphanSignals.delete(peerId);
          peer.pendingSignals.push(...orphans);
        }
      } else {
        const queued = orphanSignals.get(peerId) || [];
        if (queued.length < MAX_ORPHAN_SIGNALS) queued.push(signal);
        orphanSignals.set(peerId, queued);
        return;
      }
    } else if (type === 'offer') {
      peer.initiator = false;
    }
    if (!localStream) {
      peer.pendingSignals.push(signal);
      return;
    }
    processSignal(peer, signal).then(() => drainPending(peer));
  }

  function stop() {
    if (stopped) return;
    stopped = true;
    for (const peerId of [...peers.keys()]) closePeer(peerId);
    orphanSignals.clear();
    localStream = null;
  }

  return {
    setLocalStream,
    setParticipants,
    handleRtc,
    stop,
    getRemoteCount: () => remoteCount,
    getPeerIds: () => [...peers.keys()],
  };
}
