/**
 * Мобильная сессия 1:1 звонка на фейковом react-native-webrtc и фейковом сокете.
 */
const { createCallSession } = require('./callSession');

function createFakeWebrtc() {
  class FakeTrack {
    constructor(kind) {
      this.kind = kind;
      this.enabled = true;
      this.stopped = false;
    }
    stop() {
      this.stopped = true;
    }
  }
  class FakeStream {
    constructor(tracks) {
      this.tracks = tracks || [];
    }
    getTracks() {
      return this.tracks;
    }
    getAudioTracks() {
      return this.tracks.filter((t) => t.kind === 'audio');
    }
    getVideoTracks() {
      return this.tracks.filter((t) => t.kind === 'video');
    }
    toURL() {
      return 'rtc://fake-stream';
    }
  }
  class FakePC {
    constructor() {
      this.connectionState = 'new';
      this.localDescription = null;
      this.remoteDescription = null;
      this.senders = [];
      this.closed = false;
      createdPCs.push(this);
    }
    async createOffer() {
      return { type: 'offer', sdp: 'v=0 fake offer' };
    }
    async createAnswer() {
      return { type: 'answer', sdp: 'v=0 fake answer' };
    }
    async setLocalDescription(desc) {
      this.localDescription = { sdp: desc.sdp };
    }
    async setRemoteDescription(desc) {
      this.remoteDescription = desc;
    }
    addTrack(track) {
      this.senders.push(track);
      return { track };
    }
    async addIceCandidate() {}
    close() {
      this.closed = true;
    }
  }
  class FakeIceCandidate {
    constructor(init) {
      Object.assign(this, init);
    }
  }
  const createdPCs = [];
  return {
    createdPCs,
    RTCPeerConnection: FakePC,
    RTCIceCandidate: FakeIceCandidate,
    MediaStream: FakeStream,
    mediaDevices: {
      async getUserMedia(constraints) {
        const tracks = [new FakeTrack('audio')];
        if (constraints.video) tracks.push(new FakeTrack('video'));
        return new FakeStream(tracks);
      },
    },
  };
}

function createFakeSocket() {
  const emitted = [];
  const handlers = {};
  return {
    emitted,
    on(event, cb) {
      handlers[event] = (handlers[event] || []).concat(cb);
    },
    off(event, cb) {
      handlers[event] = (handlers[event] || []).filter((fn) => fn !== cb);
    },
    emit(event, payload, cb) {
      emitted.push({ event, payload });
      if (cb) cb({ ok: true });
    },
    deliver(msg) {
      for (const cb of handlers['call:signal'] || []) cb(msg);
    },
  };
}

describe('mobile callSession (react-native-webrtc)', () => {
  test('дозвон mobile↔mobile: invite/accept с e2ee:false, общий SAS, состояние transport', async () => {
    const webrtc = createFakeWebrtc();
    const socketA = createFakeSocket();
    const socketB = createFakeSocket();
    const statesA = [];
    const statesB = [];
    const sasA = [];
    const sasB = [];

    const caller = createCallSession({
      socket: socketA,
      chatId: 'chat-1',
      callId: 'call_mob_1',
      myUserId: 'user-a',
      peerId: 'user-b',
      role: 'caller',
      video: false,
      webrtc,
      onState: (s, d) => statesA.push([s, d]),
      onSas: (code) => sasA.push(code),
    });
    await caller.start();
    const invite = socketA.emitted.find((e) => e.payload.kind === 'invite');
    expect(invite.payload.to).toBe('user-b');
    expect(invite.payload.payload.e2ee).toBe(false);
    expect(invite.payload.payload.video).toBe(false);

    const callee = createCallSession({
      socket: socketB,
      chatId: 'chat-1',
      callId: 'call_mob_1',
      myUserId: 'user-b',
      peerId: 'user-a',
      role: 'callee',
      video: false,
      webrtc,
      onState: (s, d) => statesB.push([s, d]),
      onSas: (code) => sasB.push(code),
    });
    await callee.acceptInvite({
      sdp: invite.payload.payload.sdp,
      pub: invite.payload.payload.pub,
      video: false,
      e2ee: false,
    });
    const accept = socketB.emitted.find((e) => e.payload.kind === 'accept');
    expect(accept.payload.payload.e2ee).toBe(false);
    expect(sasB[0]).toMatch(/^\d{3} \d{3}$/);

    socketA.deliver({
      chatId: 'chat-1',
      callId: 'call_mob_1',
      from: 'user-b',
      to: 'user-a',
      kind: 'accept',
      payload: accept.payload.payload,
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(statesA[statesA.length - 1]).toEqual(['negotiating', undefined]);
    expect(sasA[0]).toBe(sasB[0]);

    webrtc.createdPCs[0].connectionState = 'connected';
    webrtc.createdPCs[0].onconnectionstatechange();
    expect(statesA[statesA.length - 1]).toEqual(['connected', 'transport']);
    expect(caller.e2eeActive).toBe(false);
    expect(caller.transportOnly).toBe(true);

    const local = caller.localStream;
    caller.setMuted(true);
    expect(local.getAudioTracks()[0].enabled).toBe(false);
    caller.hangup();
    expect(socketA.emitted.some((e) => e.payload.kind === 'hangup')).toBe(true);
    expect(statesA[statesA.length - 1][0]).toBe('ended');
    expect(local.getAudioTracks()[0].stopped).toBe(true);
  });

  test('чужой отправитель игнорируется, decline завершает звонок', async () => {
    const webrtc = createFakeWebrtc();
    const socket = createFakeSocket();
    const states = [];
    const session = createCallSession({
      socket,
      chatId: 'chat-1',
      callId: 'call_mob_2',
      myUserId: 'user-a',
      peerId: 'user-b',
      role: 'caller',
      video: true,
      webrtc,
      onState: (s, d) => states.push([s, d]),
    });
    await session.start();
    socket.deliver({
      chatId: 'chat-1',
      callId: 'call_mob_2',
      from: 'intruder',
      to: 'user-a',
      kind: 'decline',
      payload: {},
    });
    expect(states.some(([s]) => s === 'ended')).toBe(false);

    socket.deliver({
      chatId: 'chat-1',
      callId: 'call_mob_2',
      from: 'user-b',
      to: 'user-a',
      kind: 'decline',
      payload: {},
    });
    expect(states[states.length - 1][0]).toBe('ended');
  });
});
