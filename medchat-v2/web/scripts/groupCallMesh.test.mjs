import test from 'node:test';
import assert from 'node:assert/strict';

import { createGroupCallMesh, isGroupMeshSupported } from '../src/services/groupCallMesh.js';

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

function createFakeScope() {
  const pcs = [];
  class FakeTrack {
    constructor(kind) {
      this.kind = kind;
    }
  }
  class FakeStream {
    constructor(tracks) {
      this.tracks = tracks || [];
    }
    getTracks() {
      return this.tracks;
    }
  }
  class FakePC {
    constructor(config) {
      this.config = config;
      this.connectionState = 'new';
      this.localDescription = null;
      this.remoteDescription = null;
      this.trackList = [];
      this.candidates = [];
      this.closed = false;
      pcs.push(this);
    }
    addTrack(track) {
      this.trackList.push(track);
      return { track };
    }
    async createOffer() {
      return { type: 'offer', sdp: 'v=0 offer' };
    }
    async createAnswer() {
      return { type: 'answer', sdp: 'v=0 answer' };
    }
    async setLocalDescription(desc) {
      this.localDescription = { type: desc.type, sdp: desc.sdp };
    }
    async setRemoteDescription(desc) {
      this.remoteDescription = { type: desc.type, sdp: desc.sdp };
    }
    async addIceCandidate(candidate) {
      this.candidates.push(candidate);
    }
    close() {
      this.closed = true;
    }
  }
  return {
    pcs,
    RTCPeerConnection: FakePC,
    MediaStream: FakeStream,
    navigator: { mediaDevices: { getUserMedia: async () => new FakeStream([new FakeTrack('audio')]) } },
    FakeTrack,
    FakeStream,
  };
}

function makeSession() {
  const sent = [];
  return {
    sent,
    sendRtc(to, type, data) {
      sent.push({ to, type, data });
      return { ok: true };
    },
  };
}

test('group call mesh: detects WebRTC support', () => {
  const scope = createFakeScope();
  assert.equal(isGroupMeshSupported(scope), true);
  assert.equal(isGroupMeshSupported({}), false);
});

test('group call mesh: smaller id initiates offer, handles answer and ICE in mobile wire format', async () => {
  const scope = createFakeScope();
  const session = makeSession();
  const states = [];
  const mesh = createGroupCallMesh({
    session,
    myUserId: 'user-a',
    scope,
    onPeerState: (peerId, state) => states.push([peerId, state]),
  });
  const stream = new scope.FakeStream([new scope.FakeTrack('audio')]);
  mesh.setLocalStream(stream);
  mesh.setParticipants([
    { userId: 'user-a', self: true, transport: 'frame', meshCapable: true },
    { userId: 'user-z', self: false, transport: 'mesh', meshCapable: false },
    { userId: 'user-b', self: false, transport: 'frame', meshCapable: true },
  ]);
  await tick();
  await tick();
  assert.equal(scope.pcs.length, 1);
  assert.equal(scope.pcs[0].trackList.length, 1);
  assert.equal(session.sent.length, 1);
  assert.equal(session.sent[0].to, 'user-z');
  assert.equal(session.sent[0].type, 'offer');
  assert.deepEqual(session.sent[0].data, { sdp: { type: 'offer', sdp: 'v=0 offer' } });

  mesh.handleRtc({ from: 'user-z', type: 'answer', data: { sdp: { type: 'answer', sdp: 'v=0 remote' } } });
  await tick();
  assert.equal(scope.pcs[0].remoteDescription.sdp, 'v=0 remote');

  mesh.handleRtc({
    from: 'user-z',
    type: 'ice',
    data: { candidate: { candidate: 'candidate:1 1 udp 1 127.0.0.1 1 typ host' } },
  });
  await tick();
  assert.equal(scope.pcs[0].candidates.length, 1);

  mesh.stop();
  assert.equal(scope.pcs[0].closed, true);
  assert.deepEqual(mesh.getPeerIds(), []);
  assert.deepEqual(states, []);
});

test('group call mesh: answers an incoming offer, attaches remote audio and closes on leave', async () => {
  const scope = createFakeScope();
  const appended = [];
  const fakeAudio = () => ({
    srcObject: null,
    parentNode: null,
    setAttribute() {},
    play() {
      return Promise.resolve();
    },
  });
  scope.document = {
    body: {
      appendChild(el) {
        el.parentNode = scope.document.body;
        appended.push(el);
      },
      removeChild(el) {
        el.parentNode = null;
      },
    },
    createElement(tag) {
      assert.equal(tag, 'audio');
      const el = fakeAudio();
      el.remove = () => scope.document.body.removeChild(el);
      return el;
    },
  };
  const session = makeSession();
  const remoteCounts = [];
  const mesh = createGroupCallMesh({
    session,
    myUserId: 'user-z',
    scope,
    onRemoteCount: (count) => remoteCounts.push(count),
  });
  mesh.setLocalStream(new scope.FakeStream([new scope.FakeTrack('audio')]));

  mesh.handleRtc({ from: 'user-a', type: 'offer', data: { sdp: { type: 'offer', sdp: 'v=0 from a' } } });
  await tick();
  await tick();
  await tick();
  assert.equal(scope.pcs.length, 1);
  assert.equal(scope.pcs[0].remoteDescription.sdp, 'v=0 from a');
  const answer = session.sent.find((entry) => entry.type === 'answer');
  assert.ok(answer);
  assert.deepEqual(answer.data, { sdp: { type: 'answer', sdp: 'v=0 answer' } });

  const remoteStream = new scope.FakeStream([new scope.FakeTrack('audio')]);
  scope.pcs[0].ontrack({ streams: [remoteStream], track: remoteStream.tracks[0] });
  assert.equal(appended.length, 1);
  assert.equal(appended[0].srcObject, remoteStream);
  assert.deepEqual(remoteCounts, [1]);

  mesh.setParticipants([
    { userId: 'user-z', self: true, transport: 'frame', meshCapable: true },
  ]);
  assert.equal(scope.pcs[0].closed, true);
  assert.equal(appended[0].parentNode, null);
  assert.deepEqual(remoteCounts, [1, 0]);
});
