/**
 * Медиатранспорт группового звонка поверх frame-level E2EE сессии
 * (`groupCallSession`): захват микрофона через MediaRecorder (WebM/Opus),
 * нарезка на чанки, шифрование каждого чанка `session.sendFrame('audio', …)`
 * и сборка расшифрованных чанков от каждого отправителя через MediaSource
 * в отдельном <audio>. Сервер видит только зашифрованные кадры.
 *
 * Первый чанк MediaRecorder содержит WebM-заголовок (init segment). Кадр в
 * сессии = 1 байт типа (0 — init, 1 — медиа) + байты чанка. При смене epoch
 * или входе нового участника отправитель повторяет init; получатель, у
 * которого ещё нет заголовка, буферизует медиа-чанки до него, а повторный
 * init от уже инициализированного получателя игнорируется.
 */
import { createTraceId, traceEvent } from './trace.js';

const FRAME_INIT = 0;
const FRAME_MEDIA = 1;
const TIMESLICE_MS = 250;
const MAX_PENDING_CHUNKS = 64;
const MIME_CANDIDATES = ['audio/webm;codecs=opus', 'audio/webm'];

function pickMimeType(scope) {
  const Recorder = scope.MediaRecorder;
  if (!Recorder || typeof Recorder.isTypeSupported !== 'function') return '';
  for (const candidate of MIME_CANDIDATES) {
    try {
      if (Recorder.isTypeSupported(candidate)) return candidate;
    } catch (error) {
      // проба кодека не должна ломать запуск
    }
  }
  return '';
}

export function isGroupMediaSupported(scope = globalThis) {
  if (!scope) return false;
  const nav = scope.navigator;
  return !!(
    nav &&
    nav.mediaDevices &&
    typeof nav.mediaDevices.getUserMedia === 'function' &&
    typeof scope.MediaRecorder === 'function' &&
    typeof scope.MediaSource === 'function' &&
    scope.URL &&
    typeof scope.URL.createObjectURL === 'function'
  );
}

export function createGroupCallMedia({
  session,
  scope = globalThis,
  onLocalStream,
  onRemoteCount,
  onError,
  onState,
} = {}) {
  if (!session || typeof session.sendFrame !== 'function') {
    throw new Error('GROUP_MEDIA_SESSION_INVALID');
  }
  const traceId = createTraceId('gcall');
  let state = 'idle';
  let stream = null;
  let recorder = null;
  let initBytes = null;
  let lastEpoch = null;
  let stopped = false;
  let initBroadcastScheduled = false;
  let sendQueue = Promise.resolve();
  const receivers = new Map();

  function report(code) {
    traceEvent({
      traceId,
      component: 'call',
      eventType: 'call.group.media.error',
      result: 'error',
      errorCode: code,
    });
    if (onError) onError(code);
  }

  function setState(next) {
    state = next;
    if (onState) onState(next);
  }

  function sendTypedFrame(type, bytes) {
    if (stopped) return;
    const frame = new Uint8Array(bytes.length + 1);
    frame[0] = type;
    frame.set(bytes, 1);
    const result = session.sendFrame('audio', frame);
    if (!result || !result.ok) report('GROUP_MEDIA_FRAME_SEND_FAILED');
  }

  function enqueueBlob(blob) {
    sendQueue = sendQueue.then(async () => {
      if (stopped) return;
      try {
        const bytes = new Uint8Array(await blob.arrayBuffer());
        if (!bytes.length) return;
        let type = FRAME_MEDIA;
        if (!initBytes) {
          initBytes = bytes;
          type = FRAME_INIT;
        }
        sendTypedFrame(type, bytes);
      } catch (error) {
        report('GROUP_MEDIA_CHUNK_FAILED');
      }
    });
    return sendQueue;
  }

  function broadcastInit() {
    if (stopped || !initBytes || state !== 'live') return;
    sendTypedFrame(FRAME_INIT, initBytes);
  }

  // Новый участник или новый epoch получает sender key отдельными
  // group_key-кадрами; отложенный на микрозадачу init уходит в тот же
  // сокет уже после них, поэтому доставляется получателю следом.
  function scheduleBroadcastInit() {
    if (stopped || initBroadcastScheduled) return;
    initBroadcastScheduled = true;
    Promise.resolve().then(() => {
      initBroadcastScheduled = false;
      broadcastInit();
    });
  }

  function pump(receiver) {
    if (receiver.closed || receiver.appending || !receiver.sourceBuffer) return;
    const next = receiver.queue.shift();
    if (!next) return;
    receiver.appending = true;
    try {
      receiver.sourceBuffer.appendBuffer(next);
    } catch (error) {
      receiver.appending = false;
      receiver.queue = [];
      report('GROUP_MEDIA_BUFFER_ERROR');
    }
  }

  function closeReceiver(receiver) {
    receiver.closed = true;
    receiver.pending = [];
    receiver.queue = [];
    try {
      if (receiver.audio) {
        if (typeof receiver.audio.pause === 'function') receiver.audio.pause();
        receiver.audio.src = '';
        if (
          scope.document &&
          scope.document.body &&
          typeof scope.document.body.removeChild === 'function'
        ) {
          try {
            scope.document.body.removeChild(receiver.audio);
          } catch (error) {
            // элемент уже удалён
          }
        }
      }
    } catch (error) {
      // очистка плеера не должна мешать остановке
    }
    try {
      if (receiver.url && scope.URL && typeof scope.URL.revokeObjectURL === 'function') {
        scope.URL.revokeObjectURL(receiver.url);
      }
    } catch (error) {
      // ignore
    }
    try {
      if (
        receiver.mediaSource &&
        receiver.mediaSource.readyState === 'open' &&
        typeof receiver.mediaSource.endOfStream === 'function'
      ) {
        receiver.mediaSource.endOfStream();
      }
    } catch (error) {
      // ignore
    }
  }

  function createReceiver(from, epoch) {
    let mediaSource;
    try {
      mediaSource = new scope.MediaSource();
    } catch (error) {
      report('GROUP_MEDIA_BUFFER_ERROR');
      return null;
    }
    const receiver = {
      from,
      epoch,
      mediaSource,
      audio: null,
      url: null,
      sourceBuffer: null,
      initialized: false,
      pending: [],
      queue: [],
      appending: false,
      closed: false,
    };
    try {
      if (scope.document && typeof scope.document.createElement === 'function') {
        const audio = scope.document.createElement('audio');
        audio.autoplay = true;
        if (typeof audio.setAttribute === 'function') audio.setAttribute('playsinline', '');
        if (audio.style) audio.style.display = 'none';
        if (scope.URL && typeof scope.URL.createObjectURL === 'function') {
          receiver.url = scope.URL.createObjectURL(mediaSource);
          audio.src = receiver.url;
        }
        if (
          scope.document.body &&
          typeof scope.document.body.appendChild === 'function'
        ) {
          scope.document.body.appendChild(audio);
        }
        if (typeof audio.play === 'function') {
          const played = audio.play();
          if (played && typeof played.catch === 'function') played.catch(() => {});
        }
        receiver.audio = audio;
      }
    } catch (error) {
      report('GROUP_MEDIA_PLAYER_ERROR');
    }
    if (typeof mediaSource.addEventListener === 'function') {
      mediaSource.addEventListener('sourceopen', () => {
        if (receiver.closed) return;
        try {
          const sourceBuffer = mediaSource.addSourceBuffer('audio/webm; codecs="opus"');
          receiver.sourceBuffer = sourceBuffer;
          if (typeof sourceBuffer.addEventListener === 'function') {
            sourceBuffer.addEventListener('updateend', () => {
              receiver.appending = false;
              pump(receiver);
            });
            sourceBuffer.addEventListener('error', () => report('GROUP_MEDIA_BUFFER_ERROR'));
          }
          pump(receiver);
        } catch (error) {
          report('GROUP_MEDIA_BUFFER_ERROR');
        }
      });
    }
    return receiver;
  }

  function initializeReceiver(receiver, initPayload) {
    if (receiver.closed || receiver.initialized) return;
    receiver.initialized = true;
    receiver.queue.push(initPayload);
    for (const chunk of receiver.pending) receiver.queue.push(chunk);
    receiver.pending = [];
    pump(receiver);
  }

  function enqueueReceiverChunk(receiver, payload) {
    if (receiver.closed) return;
    if (!receiver.initialized) {
      receiver.pending.push(payload);
      if (receiver.pending.length > MAX_PENDING_CHUNKS) receiver.pending.shift();
      return;
    }
    receiver.queue.push(payload);
    pump(receiver);
  }

  function handleFrame(frame) {
    if (stopped || !frame) return;
    if (frame.kind !== 'audio') return;
    if (!(frame.plaintext instanceof Uint8Array) || frame.plaintext.length < 2) return;
    const from = String(frame.from || '');
    if (!from) return;
    const epoch = Number.isInteger(frame.epoch) ? frame.epoch : 0;
    const type = frame.plaintext[0];
    if (type !== FRAME_INIT && type !== FRAME_MEDIA) return;
    const payload = frame.plaintext.subarray(1);
    for (const [existingKey, existing] of receivers.entries()) {
      if (existing.from === from && existing.epoch !== epoch) {
        closeReceiver(existing);
        receivers.delete(existingKey);
      }
    }
    const key = `${from}:${epoch}`;
    let receiver = receivers.get(key);
    if (!receiver) {
      receiver = createReceiver(from, epoch);
      if (!receiver) return;
      receivers.set(key, receiver);
      if (onRemoteCount) onRemoteCount(receivers.size);
    }
    if (type === FRAME_INIT) {
      initializeReceiver(receiver, payload);
      return;
    }
    enqueueReceiverChunk(receiver, payload);
  }

  function notifyEpoch(epoch) {
    if (!Number.isInteger(epoch) || epoch === lastEpoch) return;
    lastEpoch = epoch;
    scheduleBroadcastInit();
  }

  function notifyParticipants() {
    scheduleBroadcastInit();
  }

  async function start() {
    if (state !== 'idle') return { ok: false, error: 'already_started' };
    if (!isGroupMediaSupported(scope)) {
      report('GROUP_MEDIA_UNSUPPORTED');
      setState('failed');
      return { ok: false, error: 'GROUP_MEDIA_UNSUPPORTED' };
    }
    setState('starting');
    try {
      stream = await scope.navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
        video: false,
      });
    } catch (error) {
      const code =
        error && (error.name === 'NotAllowedError' || error.name === 'SecurityError')
          ? 'GROUP_MEDIA_PERMISSION_DENIED'
          : 'GROUP_MEDIA_CAPTURE_FAILED';
      report(code);
      setState('failed');
      return { ok: false, error: code };
    }
    if (stopped) {
      try {
        for (const track of stream.getTracks()) track.stop();
      } catch (error) {
        // ignore
      }
      return { ok: false, error: 'stopped' };
    }
    if (onLocalStream) onLocalStream(stream);
    try {
      const mimeType = pickMimeType(scope);
      recorder = mimeType
        ? new scope.MediaRecorder(stream, { mimeType })
        : new scope.MediaRecorder(stream);
      recorder.ondataavailable = (event) => {
        if (event && event.data && event.data.size > 0) enqueueBlob(event.data);
      };
      recorder.onerror = () => {
        report('GROUP_MEDIA_RECORDER_ERROR');
        setState('failed');
      };
      recorder.start(TIMESLICE_MS);
    } catch (error) {
      report('GROUP_MEDIA_RECORDER_ERROR');
      setState('failed');
      return { ok: false, error: 'GROUP_MEDIA_RECORDER_ERROR' };
    }
    setState('live');
    traceEvent({
      traceId,
      component: 'call',
      eventType: 'call.group.media.start',
      result: 'ok',
    });
    return { ok: true };
  }

  function setMuted(muted) {
    if (!stream || typeof stream.getAudioTracks !== 'function') return;
    for (const track of stream.getAudioTracks()) track.enabled = !muted;
  }

  function stop() {
    if (stopped) return;
    stopped = true;
    try {
      if (recorder && recorder.state !== 'inactive' && typeof recorder.stop === 'function') {
        recorder.stop();
      }
    } catch (error) {
      // ignore
    }
    recorder = null;
    if (stream) {
      const tracks = typeof stream.getTracks === 'function' ? stream.getTracks() : [];
      for (const track of tracks) {
        try {
          track.stop();
        } catch (error) {
          // ignore
        }
      }
    }
    stream = null;
    for (const receiver of receivers.values()) closeReceiver(receiver);
    receivers.clear();
    if (onRemoteCount) onRemoteCount(0);
    initBytes = null;
    setState('stopped');
  }

  return {
    start,
    stop,
    handleFrame,
    notifyEpoch,
    notifyParticipants,
    setMuted,
    getState: () => state,
    getReceiverCount: () => receivers.size,
  };
}
