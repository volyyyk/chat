/**
 * Мобильная сессия группового звонка (mesh WebRTC) на фейковом
 * react-native-webrtc и фейковом socket.io-релее между участниками.
 */
const { createGroupCallSession } = require('./groupCallSession');

const tick = () => new Promise((resolve) => setTimeout(resolve, 20));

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
  const createdPCs = [];
  class FakePC {
    constructor(config) {
      this.config = config;
      this.connectionState = 'new';
      this.iceConnectionState = 'new';
      this.localDescription = null;
      this.remoteDescription = null;
      this.senders = [];
      this.candidates = [];
      this.closed = false;
      createdPCs.push(this);
    }
    async createOffer() {
      return { type: 'offer', sdp: `v=0 offer from ${this.id || '?'}` };
    }
    async createAnswer() {
      return { type: 'answer', sdp: 'v=0 fake answer' };
    }
    async setLocalDescription(desc) {
      this.localDescription = { type: desc.type, sdp: desc.sdp };
    }
    async setRemoteDescription(desc) {
      this.remoteDescription = { type: desc.type, sdp: desc.sdp };
    }
    addTrack(track) {
      this.senders.push(track);
      return { track };
    }
    async addIceCandidate(candidate) {
      this.candidates.push(candidate);
    }
    close() {
      this.closed = true;
    }
  }
  class FakeIceCandidate {
    constructor(init) {
      Object.assign(this, init);
    }
  }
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

function createRelay() {
  const sockets = [];
  const allEmits = [];
  return {
    sockets,
    allEmits,
    connect(userId) {
      const handlers = {};
      const socket = {
        userId,
        emitted: [],
        on(event, cb) {
          handlers[event] = (handlers[event] || []).concat(cb);
        },
        off(event, cb) {
          handlers[event] = (handlers[event] || []).filter((fn) => fn !== cb);
        },
        emit(event, payload, cb) {
          socket.emitted.push({ event, payload });
          allEmits.push({ from: userId, event, payload });
          if (event === 'call:group') {
            for (const other of sockets) {
              if (other === socket) continue;
              const message = {
                chatId: payload.chatId,
                callId: payload.callId,
                to: payload.to,
                kind: payload.kind,
                payload: payload.payload,
                from: userId,
              };
              for (const handler of other._handlers['call:group'] || []) handler(message);
            }
          }
          if (cb) cb({ ok: true });
        },
        delta: 0,
        get _handlers() {
          return handlers;
        },
      };
      sockets.push(socket);
      return socket;
    },
  };
}

function createSession(relay, webrtc, userId, callId, extra = {}) {
  const socket = relay.connect(userId);
  const states = [];
  const participants = [];
  const sas = [];
  const remote = [];
  const errors = [];
  const session = createGroupCallSession({
    socket,
    chatId: 'chat-g',
    callId,
    myUserId: userId,
    video: false,
    webrtc,
    onState: (state, detail) => states.push([state, detail]),
    onParticipants: (list) => participants.push(list),
    onSas: (code) => sas.push(code),
    onRemoteStream: (peerId, stream) => remote.push([peerId, stream]),
    onError: (code) => errors.push(code),
    ...extra,
  });
  return { session, socket, states, participants, sas, remote, errors };
}

describe('mobile groupCallSession (mesh WebRTC)', () => {
  test('два участника входят, обмениваются offer/answer/ICE, видят общий SAS и remote stream', async () => {
    const webrtc = createFakeWebrtc();
    const relay = createRelay();
    const a = createSession(relay, webrtc, 'user-a', 'gcall_test_1');
    const b = createSession(relay, webrtc, 'user-b', 'gcall_test_1');

    const joinA = await a.session.join();
    expect(joinA).toEqual({ ok: true });
    const joinB = await b.session.join();
    expect(joinB).toEqual({ ok: true });

    await tick();
    await tick();

    const joinMsg = a.socket.emitted.find((e) => e.payload.kind === 'group_join');
    expect(joinMsg.payload.payload.transport).toBe('mesh');
    expect(joinMsg.payload.callId).toBe('gcall_test_1');

    // A, уже бывший в звонке, отвечает B на group_join своим group_peer.
    const peerMsgs = relay.allEmits.filter((e) => e.payload.kind === 'group_peer');
    expect(peerMsgs.length).toBe(1);
    expect(peerMsgs[0].from).toBe('user-a');
    expect(peerMsgs[0].payload.to).toBe('user-b');
    expect(peerMsgs[0].payload.payload.transport).toBe('mesh');

    const rtc = relay.allEmits.filter((e) => e.payload.kind === 'group_rtc');
    const offers = rtc.filter((e) => e.payload.payload.type === 'offer');
    const answers = rtc.filter((e) => e.payload.payload.type === 'answer');
    expect(offers.length).toBe(1);
    expect(answers.length).toBe(1);
    expect(offers[0].from).toBe('user-a');
    expect(offers[0].payload.to).toBe('user-b');
    expect(offers[0].payload.payload.to).toBe('user-b');
    expect(answers[0].from).toBe('user-b');
    expect(answers[0].payload.to).toBe('user-a');
    expect(typeof offers[0].payload.payload.data).toBe('string');

    expect(webrtc.createdPCs.length).toBe(2);
    for (const pc of webrtc.createdPCs) {
      expect(pc.closed).toBe(false);
      expect(pc.senders.length).toBe(1);
      expect(pc.remoteDescription).toBeTruthy();
    }

    // ICE: кандидат A доезжает до B и наоборот.
    webrtc.createdPCs[0].onicecandidate({
      candidate: { toJSON: () => ({ candidate: 'candidate:1', sdpMid: '0', sdpMLineIndex: 0 }) },
    });
    webrtc.createdPCs[1].onicecandidate({
      candidate: { candidate: 'candidate:2', sdpMid: '0', sdpMLineIndex: 0 },
    });
    await tick();
    const afterIce = relay.allEmits.filter((e) => e.payload.kind === 'group_rtc' && e.payload.payload.type === 'ice');
    expect(afterIce.length).toBe(2);
    expect(webrtc.createdPCs[0].candidates.length).toBe(1);
    expect(webrtc.createdPCs[1].candidates.length).toBe(1);

    // Соединение установлено.
    for (const pc of webrtc.createdPCs) {
      pc.connectionState = 'connected';
      pc.onconnectionstatechange();
    }
    expect(a.states[a.states.length - 1][0]).toBe('connected');
    expect(b.states[b.states.length - 1][0]).toBe('connected');

    // Входящие потоки: у каждого по одному remote участнику.
    const remoteStreamA = new webrtc.MediaStream([]);
    webrtc.createdPCs[0].ontrack({ streams: [remoteStreamA] });
    const remoteStreamB = new webrtc.MediaStream([]);
    webrtc.createdPCs[1].ontrack({ streams: [remoteStreamB] });
    expect(a.remote.length).toBe(1);
    expect(a.remote[0][0]).toBe('user-b');
    expect(b.remote[0][0]).toBe('user-a');

    // Списки участников и общий SAS.
    const listA = a.session.participants;
    expect(listA.map((p) => p.userId).sort()).toEqual(['user-a', 'user-b']);
    expect(a.sas[a.sas.length - 1]).toMatch(/^\d{3} \d{3}$/);
    expect(a.sas[a.sas.length - 1]).toBe(b.sas[b.sas.length - 1]);

    // Микрофон выключается у своего трека.
    a.session.setMuted(true);
    expect(a.session.localStream.getAudioTracks()[0].enabled).toBe(false);
    a.session.setVideoEnabled(true);
    expect(a.session.muted).toBe(true);

    // Выход B: A убирает участника, закрывает PC и пересчитывает SAS.
    const sasBefore = a.sas[a.sas.length - 1];
    const pcForB = webrtc.createdPCs[0];
    await b.session.leave();
    await tick();
    expect(b.states[b.states.length - 1][0]).toBe('ended');
    expect(pcForB.closed).toBe(true);
    expect(a.session.participants.map((p) => p.userId)).toEqual(['user-a']);
    expect(a.sas[a.sas.length - 1]).not.toBe(sasBefore);
    expect(a.states[a.states.length - 1][0]).toBe('joined');
    expect(relay.allEmits.some((e) => e.payload.kind === 'group_leave' && e.from === 'user-b')).toBe(true);

    await a.session.leave();
    expect(a.states[a.states.length - 1][0]).toBe('ended');
  });

  test('участник с транспортом frame виден в списке, но WebRTC к нему не строится и в SAS он не входит', async () => {
    const webrtc = createFakeWebrtc();
    const relay = createRelay();
    const a = createSession(relay, webrtc, 'user-a', 'gcall_test_2');
    await a.session.join();
    await tick();

    const framePub = 'A'.repeat(43) + '=';
    // Симулируем group_join от веб-клиента с транспортом frame напрямую через обработчик.
    const handlers = relay.sockets[0]._handlers['call:group'];
    const sasBefore = a.sas[a.sas.length - 1];
    for (const handler of handlers) {
      handler({
        chatId: 'chat-g',
        callId: 'gcall_test_2',
        from: 'user-web',
        to: null,
        kind: 'group_join',
        payload: { pub: framePub, video: false, transport: 'frame' },
      });
    }
    await tick();
    const web = a.session.participants.find((p) => p.userId === 'user-web');
    expect(web).toBeTruthy();
    expect(web.transport).toBe('frame');
    expect(a.session.participants.length).toBe(2);
    expect(webrtc.createdPCs.length).toBe(0);
    expect(a.sas[a.sas.length - 1]).toBe(sasBefore);
    expect(a.errors.length).toBe(0);

    // Ответ group_peer ушёл веб-участнику с нашим транспортом mesh.
    const peerReply = a.socket.emitted.find((e) => e.payload.kind === 'group_peer');
    expect(peerReply.payload.to).toBe('user-web');
    expect(peerReply.payload.payload.transport).toBe('mesh');
    await a.session.leave();
  });

  test('некорректный ключ и его подмена отклоняются, лишний адресат игнорируется', async () => {
    const webrtc = createFakeWebrtc();
    const relay = createRelay();
    const a = createSession(relay, webrtc, 'user-a', 'gcall_test_3');
    await a.session.join();
    await tick();
    const handlers = relay.sockets[0]._handlers['call:group'];
    const deliverToA = (msg) => {
      for (const handler of handlers) handler(msg);
    };

    deliverToA({
      chatId: 'chat-g',
      callId: 'gcall_test_3',
      from: 'user-bad',
      to: null,
      kind: 'group_join',
      payload: { pub: 'not-base64!', video: false, transport: 'mesh' },
    });
    expect(a.errors).toContain('GROUP_PEER_KEY_INVALID');
    expect(a.session.participants.length).toBe(1);

    const pub = 'B'.repeat(43) + '=';
    deliverToA({
      chatId: 'chat-g',
      callId: 'gcall_test_3',
      from: 'user-good',
      to: null,
      kind: 'group_join',
      payload: { pub, video: false, transport: 'mesh' },
    });
    expect(a.session.participants.length).toBe(2);
    deliverToA({
      chatId: 'chat-g',
      callId: 'gcall_test_3',
      from: 'user-good',
      to: null,
      kind: 'group_join',
      payload: { pub: 'C'.repeat(43) + '=', video: false, transport: 'mesh' },
    });
    expect(a.errors).toContain('GROUP_KEY_CHANGED');
    await tick();

    // group_rtc, адресованный не нам, игнорируется.
    const rtcCount = relay.allEmits.filter((e) => e.payload.kind === 'group_rtc').length;
    deliverToA({
      chatId: 'chat-g',
      callId: 'gcall_test_3',
      from: 'user-good',
      to: 'user-other',
      kind: 'group_rtc',
      payload: { to: 'user-other', type: 'offer', data: JSON.stringify({ sdp: { type: 'offer', sdp: 'x' } }) },
    });
    await tick();
    expect(relay.allEmits.filter((e) => e.payload.kind === 'group_rtc').length).toBe(rtcCount);
    await a.session.leave();
  });

  test('веб-участник с признаком mesh подключается по WebRTC и входит в SAS', async () => {
    const webrtc = createFakeWebrtc();
    const relay = createRelay();
    const a = createSession(relay, webrtc, 'user-a', 'gcall_test_5');
    const joined = await a.session.join();
    expect(joined).toEqual({ ok: true });
    const sasBefore = a.sas[a.sas.length - 1];
    const pub = 'D'.repeat(43) + '=';
    const deliverToA = (message) => {
      for (const handler of a.socket._handlers['call:group'] || []) handler(message);
    };
    deliverToA({
      chatId: 'chat-g',
      callId: 'gcall_test_5',
      from: 'user-z',
      to: null,
      kind: 'group_join',
      payload: { pub, video: false, transport: 'frame', mesh: true },
    });
    await tick();
    expect(webrtc.createdPCs.length).toBe(1);
    const offers = relay.allEmits.filter(
      (e) => e.payload.kind === 'group_rtc' && e.payload.payload.type === 'offer' && e.payload.to === 'user-z'
    );
    expect(offers.length).toBe(1);
    expect(a.sas[a.sas.length - 1]).not.toBe(sasBefore);
    await a.session.leave();
  });

  test('ошибка getUserMedia завершает вход без отправки group_join', async () => {
    const webrtc = createFakeWebrtc();
    webrtc.mediaDevices.getUserMedia = async () => {
      throw new Error('Permission denied');
    };
    const relay = createRelay();
    const a = createSession(relay, webrtc, 'user-a', 'gcall_test_4');
    const result = await a.session.join();
    expect(result).toEqual({ ok: false, error: 'media_failed' });
    expect(a.states[a.states.length - 1][0]).toBe('failed');
    expect(a.errors).toContain('GROUP_MEDIA_FAILED');
    expect(a.socket.emitted.some((e) => e.payload.kind === 'group_join')).toBe(false);
  });
});
