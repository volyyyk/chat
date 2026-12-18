import test from 'node:test';
import assert from 'node:assert/strict';

import {
  detectE2eeSupport,
  encryptFrameData,
  decryptFrameData,
  attachSendTransform,
  createCallSession,
} from '../src/services/callSession.js';
import { generateCallKeyPair, deriveCallSession, createFrameCipher } from '../src/services/callCrypto.js';

test('detectE2eeSupport требует Encoded Transform и у отправителя, и у приёмника', () => {
  const withTransforms = {
    RTCPeerConnection: function PC() {},
    RTCRtpSender: { prototype: { createEncodedStreams() {} } },
    RTCRtpReceiver: { prototype: { createEncodedStreams() {} } },
  };
  assert.equal(detectE2eeSupport(withTransforms), true);

  const senderOnly = {
    RTCPeerConnection: function PC() {},
    RTCRtpSender: { prototype: { createEncodedStreams() {} } },
    RTCRtpReceiver: { prototype: {} },
  };
  assert.equal(detectE2eeSupport(senderOnly), false);
  assert.equal(detectE2eeSupport({}), false);
});

test('без Encoded Transform отправка не начинается с явной ошибкой CALL_E2EE_UNSUPPORTED', () => {
  assert.throws(
    () => attachSendTransform({}, createFrameCipher({ key: new Uint8Array(32).fill(1), callId: 'call_abcdefgh', kind: 'audio' })),
    (error) => error.code === 'CALL_E2EE_UNSUPPORTED'
  );
});

test('кадр шифруется и расшифровывается на уровне данных кадра', () => {
  const caller = generateCallKeyPair();
  const callee = generateCallKeyPair();
  const callerSession = deriveCallSession({
    callId: 'call_abcdefgh',
    role: 'caller',
    mySecretKey: caller.secretKey,
    peerPublicKey: callee.publicKey,
  });
  const calleeSession = deriveCallSession({
    callId: 'call_abcdefgh',
    role: 'callee',
    mySecretKey: callee.secretKey,
    peerPublicKey: caller.publicKey,
  });
  const sendCipher = createFrameCipher({
    key: callerSession.sendKeys.audio,
    callId: 'call_abcdefgh',
    kind: 'audio',
  });
  const recvCipher = createFrameCipher({
    key: calleeSession.recvKeys.audio,
    callId: 'call_abcdefgh',
    kind: 'audio',
  });
  const frame = { data: new Uint8Array([10, 20, 30, 40]).buffer };
  encryptFrameData(sendCipher, frame);
  assert.notDeepEqual(new Uint8Array(frame.data), new Uint8Array([10, 20, 30, 40]));
  decryptFrameData(recvCipher, frame);
  assert.deepEqual(new Uint8Array(frame.data), new Uint8Array([10, 20, 30, 40]));
});

function createFakeWebrtcScope() {
  const createdPCs = [];
  const fakeStreams = () => ({
    readable: { pipeThrough() { return { pipeTo() { return Promise.resolve(); } }; } },
    writable: {},
  });
  class FakeSender {
    constructor(track) {
      this.track = track;
      this.transformed = false;
    }
    createEncodedStreams() {
      this.transformed = true;
      return fakeStreams();
    }
  }
  class FakeReceiver {
    constructor(kind) {
      this.track = { kind };
      this.transformed = false;
    }
    createEncodedStreams() {
      this.transformed = true;
      return fakeStreams();
    }
  }
  class FakePC {
    constructor() {
      this.connectionState = 'new';
      this.senders = [];
      this.receivers = [new FakeReceiver('audio')];
      this.localDescription = null;
      this.remoteDescription = null;
      createdPCs.push(this);
    }
    async createOffer() { return { type: 'offer', sdp: 'v=0 fake offer' }; }
    async createAnswer() { return { type: 'answer', sdp: 'v=0 fake answer' }; }
    async setLocalDescription(desc) { this.localDescription = { sdp: desc.sdp || 'v=0 fake local' }; }
    async setRemoteDescription(desc) { this.remoteDescription = desc; }
    addTrack(track) {
      const sender = new FakeSender(track);
      this.senders.push(sender);
      return sender;
    }
    getReceivers() { return this.receivers; }
    async addIceCandidate() {}
    close() { this.closed = true; }
  }
  class FakeTransformStream {
    constructor(init) { this.init = init; }
  }
  return {
    createdPCs,
    RTCPeerConnection: FakePC,
    RTCRtpSender: { prototype: FakeSender.prototype },
    RTCRtpReceiver: { prototype: FakeReceiver.prototype },
    TransformStream: FakeTransformStream,
    navigator: {
      mediaDevices: {
        async getUserMedia(constraints) {
          const tracks = [{ kind: 'audio', enabled: true, stop() {} }];
          if (constraints.video) tracks.push({ kind: 'video', enabled: true, stop() {} });
          return { getTracks: () => tracks };
        },
      },
    },
  };
}

function createFakeSocket() {
  const emitted = [];
  return {
    emitted,
    on() {},
    off() {},
    emit(event, payload, cb) {
      emitted.push({ event, payload });
      if (cb) cb({ ok: true });
    },
  };
}

test('звонок web↔mobile: при e2ee:false собеседник переходит на DTLS-SRTP и не вешает трансформы', async () => {
  const scope = createFakeWebrtcScope();
  const socket = createFakeSocket();
  const states = [];
  const sasValues = [];
  const session = createCallSession({
    socket,
    chatId: 'chat-1',
    callId: 'call_transport1',
    myUserId: 'user-a',
    peerId: 'user-b',
    role: 'caller',
    video: false,
    scope,
    onState: (next, detail) => states.push([next, detail]),
    onSas: (code) => sasValues.push(code),
  });
  await session.start();
  const invite = socket.emitted.find((e) => e.payload.kind === 'invite');
  assert.equal(invite.payload.payload.e2ee, true);

  const peer = generateCallKeyPair();
  session.handleSignal({
    callId: 'call_transport1',
    from: 'user-b',
    to: 'user-a',
    kind: 'accept',
    payload: { sdp: 'v=0 fake answer', pub: peer.publicKey, e2ee: false },
  });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(session.transportOnly, true);
  assert.equal(session.e2eeActive, false);
  // Трансформы не должны привязываться: мобильный peer шлёт обычный RTP.
  assert.equal(scope.createdPCs[0].senders.every((s) => !s.transformed), true);
  assert.equal(scope.createdPCs[0].receivers.every((r) => !r.transformed), true);
  scope.createdPCs[0].connectionState = 'connected';
  scope.createdPCs[0].onconnectionstatechange();
  assert.deepEqual(states[states.length - 1], ['connected', 'transport']);
  session.close(true);

  const calleeScope = createFakeWebrtcScope();
  const calleeSocket = createFakeSocket();
  const calleeStates = [];
  const callee = createCallSession({
    socket: calleeSocket,
    chatId: 'chat-1',
    callId: 'call_transport2',
    myUserId: 'user-b',
    peerId: 'user-a',
    role: 'callee',
    video: false,
    scope: calleeScope,
    onState: (next, detail) => calleeStates.push([next, detail]),
  });
  await callee.acceptInvite({ sdp: 'v=0 fake offer', pub: peer.publicKey, video: false, e2ee: false });
  const accept = calleeSocket.emitted.find((e) => e.payload.kind === 'accept');
  assert.equal(accept.payload.payload.e2ee, false);
  assert.equal(callee.transportOnly, true);
  assert.equal(callee.e2eeActive, false);
  callee.close(true);
});

test('звонок web↔web: e2ee:true включает покадровое шифрование и состояние e2ee', async () => {
  const scope = createFakeWebrtcScope();
  const socket = createFakeSocket();
  const states = [];
  const session = createCallSession({
    socket,
    chatId: 'chat-1',
    callId: 'call_e2e1',
    myUserId: 'user-a',
    peerId: 'user-b',
    role: 'caller',
    video: false,
    scope,
    onState: (next, detail) => states.push([next, detail]),
  });
  await session.start();
  const peer = generateCallKeyPair();
  session.handleSignal({
    callId: 'call_e2e1',
    from: 'user-b',
    to: 'user-a',
    kind: 'accept',
    payload: { sdp: 'v=0 fake answer', pub: peer.publicKey, e2ee: true },
  });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(session.transportOnly, false);
  assert.equal(session.e2eeActive, true);
  assert.equal(scope.createdPCs[0].senders.every((s) => s.transformed), true);
  assert.equal(scope.createdPCs[0].receivers.every((r) => r.transformed), true);
  assert.match(session.sas, /^\d{3} \d{3}$/);
  scope.createdPCs[0].connectionState = 'connected';
  scope.createdPCs[0].onconnectionstatechange();
  assert.deepEqual(states[states.length - 1], ['connected', 'e2ee']);
  session.close(true);
});
