import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

import { createGroupCallMedia, isGroupMediaSupported } from '../src/services/groupCallMedia.js';
import { createGroupCallSession } from '../src/services/groupCallSession.js';

const require = createRequire(import.meta.url);
const { validateGroupSignal } = require('../../server/src/services/callSignaling.js');

const CHAT = 'chat-group-media';
const CALL = 'call_group_media';

function tick() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function bytesOf(text) {
  return new TextEncoder().encode(text);
}

function textOf(bytes) {
  return new TextDecoder().decode(bytes);
}

function createFakeScope({ denied = false, withoutMediaSource = false } = {}) {
  const tracks = [{ kind: 'audio', enabled: true, stopped: false, stop() { this.stopped = true; } }];
  const stream = { getTracks: () => tracks, getAudioTracks: () => tracks };
  const audioElements = [];
  const revoked = [];
  const calls = { getUserMedia: 0, constraints: null };
  let urlCounter = 0;

  class FakeMediaRecorder {
    static instances = [];
    static isTypeSupported(mime) {
      return mime === 'audio/webm;codecs=opus';
    }
    constructor(mediaStream, options) {
      this.stream = mediaStream;
      this.mimeType = options && options.mimeType;
      this.state = 'inactive';
      this.ondataavailable = null;
      this.onerror = null;
      this.timeslice = null;
      FakeMediaRecorder.instances.push(this);
    }
    start(timeslice) {
      this.timeslice = timeslice;
      this.state = 'recording';
    }
    stop() {
      this.state = 'inactive';
    }
    emit(bytes) {
      const copy = new Uint8Array(bytes);
      if (this.ondataavailable) {
        this.ondataavailable({
          data: {
            size: copy.length,
            arrayBuffer: async () => copy.buffer.slice(copy.byteOffset, copy.byteOffset + copy.byteLength),
          },
        });
      }
    }
  }

  class FakeSourceBuffer {
    constructor() {
      this.chunks = [];
      this.listeners = new Map();
    }
    addEventListener(type, handler) {
      this.listeners.set(type, [...(this.listeners.get(type) || []), handler]);
    }
    appendBuffer(data) {
      this.chunks.push(new Uint8Array(data));
      queueMicrotask(() => {
        for (const handler of this.listeners.get('updateend') || []) handler();
      });
    }
  }

  class FakeMediaSource {
    static instances = [];
    constructor() {
      this.readyState = 'closed';
      this.listeners = new Map();
      this.sourceBuffers = [];
      this.mime = null;
      FakeMediaSource.instances.push(this);
    }
    addEventListener(type, handler) {
      this.listeners.set(type, [...(this.listeners.get(type) || []), handler]);
      if (type === 'sourceopen' && this.readyState === 'closed') {
        this.readyState = 'open';
        queueMicrotask(() => {
          for (const fn of this.listeners.get('sourceopen') || []) fn();
        });
      }
    }
    addSourceBuffer(mime) {
      this.mime = mime;
      const buffer = new FakeSourceBuffer();
      this.sourceBuffers.push(buffer);
      return buffer;
    }
    endOfStream() {
      this.readyState = 'ended';
    }
  }

  const document = {
    body: {
      children: [],
      appendChild(el) {
        this.children.push(el);
        el.parent = this;
      },
      removeChild(el) {
        const index = this.children.indexOf(el);
        if (index >= 0) this.children.splice(index, 1);
      },
    },
    createElement(tag) {
      const el = {
        tag,
        style: {},
        attrs: {},
        src: '',
        autoplay: false,
        paused: false,
        played: false,
        setAttribute(key, value) {
          this.attrs[key] = value;
        },
        play() {
          this.played = true;
          return Promise.resolve();
        },
        pause() {
          this.paused = true;
        },
      };
      audioElements.push(el);
      return el;
    },
  };

  const scope = {
    navigator: {
      mediaDevices: {
        async getUserMedia(constraints) {
          calls.getUserMedia += 1;
          calls.constraints = constraints;
          if (denied) {
            const error = new Error('denied');
            error.name = 'NotAllowedError';
            throw error;
          }
          return stream;
        },
      },
    },
    MediaRecorder: FakeMediaRecorder,
    URL: {
      createObjectURL() {
        urlCounter += 1;
        return `blob:fake/${urlCounter}`;
      },
      revokeObjectURL(url) {
        revoked.push(url);
      },
    },
    document,
  };
  if (!withoutMediaSource) scope.MediaSource = FakeMediaSource;

  return { scope, FakeMediaRecorder, FakeMediaSource, tracks, stream, audioElements, revoked, calls, document };
}

function createFakeSession() {
  const sent = [];
  return {
    sent,
    sendFrame(kind, plaintext) {
      sent.push({ kind, plaintext: new Uint8Array(plaintext) });
      return { ok: true };
    },
  };
}

function makeHub() {
  const peers = new Map();
  const relayed = [];
  function makeSocket(userId) {
    const handlers = new Set();
    peers.set(userId, { handlers });
    return {
      emit(event, payload, cb) {
        if (event !== 'call:group') {
          if (typeof cb === 'function') cb({ ok: true });
          return;
        }
        const checked = validateGroupSignal(payload);
        if (!checked.ok) {
          if (typeof cb === 'function') cb({ error: checked.error });
          return;
        }
        const message = {
          chatId: checked.value.chatId,
          callId: checked.value.callId,
          kind: checked.value.kind,
          payload: checked.value.payload,
          from: userId,
          to: checked.value.to,
        };
        relayed.push(message);
        for (const [peerId, peer] of peers.entries()) {
          if (peerId === userId) continue;
          for (const handler of [...peer.handlers]) handler(JSON.parse(JSON.stringify(message)));
        }
        if (typeof cb === 'function') cb({ ok: true });
      },
      on(event, handler) {
        if (event === 'call:group') handlers.add(handler);
      },
      off(event, handler) {
        if (event === 'call:group') handlers.delete(handler);
      },
    };
  }
  return { makeSocket, relayed };
}

test('group call media: encrypts outgoing chunks with init marker and reassembles incoming frames', async () => {
  const fake = createFakeScope();
  const session = createFakeSession();
  const remoteCounts = [];
  const errors = [];
  const media = createGroupCallMedia({
    session,
    scope: fake.scope,
    onRemoteCount: (count) => remoteCounts.push(count),
    onError: (code) => errors.push(code),
  });

  assert.equal(isGroupMediaSupported(fake.scope), true);
  const started = await media.start();
  assert.deepEqual(started, { ok: true });
  assert.equal(fake.calls.getUserMedia, 1);
  assert.equal(fake.calls.constraints.video, false);
  assert.equal(media.getState(), 'live');

  const recorder = fake.FakeMediaRecorder.instances[0];
  assert.equal(recorder.mimeType, 'audio/webm;codecs=opus');
  assert.equal(recorder.timeslice, 250);

  const init = bytesOf('WEBM-INIT');
  const chunkA = bytesOf('MEDIA-A');
  const chunkB = bytesOf('MEDIA-B');
  recorder.emit(init);
  recorder.emit(chunkA);
  recorder.emit(chunkB);
  await tick();

  assert.equal(session.sent.length, 3);
  assert.equal(session.sent[0].kind, 'audio');
  assert.equal(session.sent[0].plaintext[0], 0);
  assert.equal(textOf(session.sent[0].plaintext.subarray(1)), 'WEBM-INIT');
  assert.equal(session.sent[1].plaintext[0], 1);
  assert.equal(textOf(session.sent[1].plaintext.subarray(1)), 'MEDIA-A');
  assert.equal(session.sent[2].plaintext[0], 1);
  assert.equal(textOf(session.sent[2].plaintext.subarray(1)), 'MEDIA-B');

  const frameOf = (type, payload) => {
    const out = new Uint8Array(payload.length + 1);
    out[0] = type;
    out.set(payload, 1);
    return out;
  };

  // Медиа-чанк приходит раньше init: буферизуется до заголовка.
  media.handleFrame({ from: 'peer-1', kind: 'audio', epoch: 1, plaintext: frameOf(1, bytesOf('REMOTE-1')) });
  assert.equal(media.getReceiverCount(), 1);
  assert.deepEqual(remoteCounts, [1]);
  const source = fake.FakeMediaSource.instances[0];
  await tick();
  assert.equal(source.sourceBuffers.length, 1);
  assert.equal(source.mime, 'audio/webm; codecs="opus"');
  assert.equal(source.sourceBuffers[0].chunks.length, 0);

  media.handleFrame({ from: 'peer-1', kind: 'audio', epoch: 1, plaintext: frameOf(0, bytesOf('REMOTE-INIT')) });
  await tick();
  assert.deepEqual(source.sourceBuffers[0].chunks.map(textOf), ['REMOTE-INIT', 'REMOTE-1']);

  media.handleFrame({ from: 'peer-1', kind: 'audio', epoch: 1, plaintext: frameOf(1, bytesOf('REMOTE-2')) });
  await tick();
  assert.deepEqual(source.sourceBuffers[0].chunks.map(textOf), ['REMOTE-INIT', 'REMOTE-1', 'REMOTE-2']);

  // Повторный init для того же epoch игнорируется.
  media.handleFrame({ from: 'peer-1', kind: 'audio', epoch: 1, plaintext: frameOf(0, bytesOf('REMOTE-INIT')) });
  await tick();
  assert.equal(source.sourceBuffers[0].chunks.length, 3);

  // Новый epoch: старый получатель закрыт, новый собирает свой поток.
  media.handleFrame({ from: 'peer-1', kind: 'audio', epoch: 2, plaintext: frameOf(0, bytesOf('EPOCH2-INIT')) });
  media.handleFrame({ from: 'peer-1', kind: 'audio', epoch: 2, plaintext: frameOf(1, bytesOf('EPOCH2-1')) });
  await tick();
  assert.equal(media.getReceiverCount(), 1);
  const second = fake.FakeMediaSource.instances[1];
  assert.deepEqual(second.sourceBuffers[0].chunks.map(textOf), ['EPOCH2-INIT', 'EPOCH2-1']);
  assert.equal(source.readyState, 'ended');
  assert.equal(fake.audioElements[0].paused, true);

  // Битый кадр (без байта типа) и чужой kind отклоняются без создания получателя.
  media.handleFrame({ from: 'peer-2', kind: 'video', epoch: 1, plaintext: frameOf(0, bytesOf('VIDEO')) });
  media.handleFrame({ from: 'peer-2', kind: 'audio', epoch: 1, plaintext: new Uint8Array([1]) });
  assert.equal(media.getReceiverCount(), 1);

  // Mute выключает и включает трек.
  media.setMuted(true);
  assert.equal(fake.tracks[0].enabled, false);
  media.setMuted(false);
  assert.equal(fake.tracks[0].enabled, true);

  media.stop();
  assert.equal(media.getState(), 'stopped');
  assert.equal(fake.tracks[0].stopped, true);
  assert.equal(recorder.state, 'inactive');
  assert.equal(media.getReceiverCount(), 0);
  assert.deepEqual(remoteCounts, [1, 1, 0]);
  assert.equal(fake.revoked.length, 2);
  assert.equal(fake.document.body.children.length, 0);
  assert.deepEqual(errors, []);
});

test('group call media: re-broadcasts init after epoch and participant changes', async () => {
  const fake = createFakeScope();
  const session = createFakeSession();
  const media = createGroupCallMedia({ session, scope: fake.scope });
  await media.start();
  const recorder = fake.FakeMediaRecorder.instances[0];

  media.notifyEpoch(1);
  await tick();
  assert.equal(session.sent.length, 0);

  recorder.emit(bytesOf('INIT'));
  recorder.emit(bytesOf('CHUNK'));
  await tick();
  assert.equal(session.sent.length, 2);

  media.notifyEpoch(2);
  await tick();
  assert.equal(session.sent.length, 3);
  assert.equal(session.sent[2].plaintext[0], 0);
  assert.equal(textOf(session.sent[2].plaintext.subarray(1)), 'INIT');

  // Повторное уведомление о том же epoch не дублирует init.
  media.notifyEpoch(2);
  await tick();
  assert.equal(session.sent.length, 3);

  media.notifyParticipants();
  media.notifyParticipants();
  await tick();
  assert.equal(session.sent.length, 4);
  assert.equal(session.sent[3].plaintext[0], 0);

  media.stop();
});

test('group call media: fails closed without support or microphone permission', async () => {
  const unsupportedScope = { navigator: {}, MediaRecorder: function () {}, URL: {} };
  assert.equal(isGroupMediaSupported(unsupportedScope), false);
  const errors = [];
  const states = [];
  const media = createGroupCallMedia({
    session: createFakeSession(),
    scope: unsupportedScope,
    onError: (code) => errors.push(code),
    onState: (state) => states.push(state),
  });
  const result = await media.start();
  assert.equal(result.ok, false);
  assert.equal(result.error, 'GROUP_MEDIA_UNSUPPORTED');
  assert.deepEqual(errors, ['GROUP_MEDIA_UNSUPPORTED']);
  assert.deepEqual(states, ['failed']);

  const denied = createFakeScope({ denied: true });
  const deniedErrors = [];
  const deniedMedia = createGroupCallMedia({
    session: createFakeSession(),
    scope: denied.scope,
    onError: (code) => deniedErrors.push(code),
  });
  const deniedResult = await deniedMedia.start();
  assert.equal(deniedResult.ok, false);
  assert.equal(deniedResult.error, 'GROUP_MEDIA_PERMISSION_DENIED');
  assert.deepEqual(deniedErrors, ['GROUP_MEDIA_PERMISSION_DENIED']);
  assert.equal(deniedMedia.getState(), 'failed');
});

test('group call media: end-to-end chunk roundtrip through real E2EE session', async () => {
  const hub = makeHub();
  const peerA = createFakeScope();
  const peerB = createFakeScope();
  let mediaA;
  let mediaB;
  const sessionA = createGroupCallSession({
    socket: hub.makeSocket('user-a'),
    chatId: CHAT,
    callId: CALL,
    myUserId: 'user-a',
    onFrame: (frame) => mediaA && mediaA.handleFrame(frame),
    onParticipants: () => mediaA && mediaA.notifyParticipants(),
    onSas: (sas, epoch) => mediaA && mediaA.notifyEpoch(epoch),
  });
  const sessionB = createGroupCallSession({
    socket: hub.makeSocket('user-b'),
    chatId: CHAT,
    callId: CALL,
    myUserId: 'user-b',
    onFrame: (frame) => mediaB && mediaB.handleFrame(frame),
    onParticipants: () => mediaB && mediaB.notifyParticipants(),
    onSas: (sas, epoch) => mediaB && mediaB.notifyEpoch(epoch),
  });
  mediaA = createGroupCallMedia({ session: sessionA, scope: peerA.scope });
  mediaB = createGroupCallMedia({ session: sessionB, scope: peerB.scope });

  assert.deepEqual(await sessionA.join(false), { ok: true });
  assert.deepEqual(await sessionB.join(false), { ok: true });
  await tick();

  await mediaA.start();
  const recorderA = peerA.FakeMediaRecorder.instances[0];
  const init = bytesOf('WEBM-HEADER-A');
  const chunk = bytesOf('OPUS-CHUNK-A');
  recorderA.emit(init);
  recorderA.emit(chunk);
  await tick();
  await tick();

  const receiver = peerB.FakeMediaSource.instances[0];
  assert.ok(receiver, 'receiver MediaSource created on peer B');
  const received = receiver.sourceBuffers[0].chunks.map(textOf);
  assert.deepEqual(received, ['WEBM-HEADER-A', 'OPUS-CHUNK-A']);

  const framesOnWire = hub.relayed.filter((message) => message.kind === 'group_frame');
  assert.equal(framesOnWire.length, 2);
  const wire = JSON.stringify(framesOnWire);
  assert.equal(wire.includes('WEBM-HEADER-A'), false);
  assert.equal(wire.includes('OPUS-CHUNK-A'), false);

  mediaA.stop();
  mediaB.stop();
  await Promise.all([sessionA.leave(), sessionB.leave()]);
});
