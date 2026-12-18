import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

import { createGroupCallSession } from '../src/services/groupCallSession.js';

const require = createRequire(import.meta.url);
const { validateGroupSignal } = require('../../server/src/services/callSignaling.js');

const CHAT = 'chat-group-alpha';
const CALL = 'call_group_alpha';

function tick() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function createHub() {
  const peers = new Map();
  const relayed = [];
  const held = [];

  function hold(predicate) {
    held.push(predicate);
  }

  function isHeld(message) {
    const index = held.findIndex((predicate) => predicate(message));
    if (index === -1) return false;
    held.splice(index, 1);
    return true;
  }

  function makeSocket(userId) {
    const handlerList = new Set();
    peers.set(userId, { handlerList });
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
        if (isHeld(message)) {
          if (typeof cb === 'function') cb({ ok: true });
          return;
        }
        for (const [peerId, peer] of peers.entries()) {
          if (peerId === userId) continue;
          for (const handler of [...peer.handlerList]) handler(JSON.parse(JSON.stringify(message)));
        }
        if (typeof cb === 'function') cb({ ok: true });
      },
      on(event, handler) {
        if (event === 'call:group') handlerList.add(handler);
      },
      off(event, handler) {
        if (event === 'call:group') handlerList.delete(handler);
      },
      handlerList,
    };
  }

  function deliver(to, message) {
    const peer = peers.get(to);
    if (!peer) return;
    for (const handler of [...peer.handlerList]) handler(JSON.parse(JSON.stringify(message)));
  }

  return { makeSocket, deliver, relayed, hold };
}

function makeSession(hub, userId) {
  const received = [];
  const sas = [];
  const errors = [];
  const states = [];
  const participants = [];
  const session = createGroupCallSession({
    socket: hub.makeSocket(userId),
    chatId: CHAT,
    callId: CALL,
    myUserId: userId,
    onFrame: (frame) => received.push(frame),
    onSas: (value, epoch) => sas.push({ value, epoch }),
    onError: (code) => errors.push(code),
    onState: (state) => states.push(state),
    onParticipants: (list) => participants.push(list),
  });
  return { session, received, sas, errors, states, participants };
}

test('group call session: participants join, exchange keys and decrypt media frames', async () => {
  const hub = createHub();
  const a = makeSession(hub, 'user-a');
  const b = makeSession(hub, 'user-b');
  const c = makeSession(hub, 'user-c');

  assert.deepEqual(await a.session.join(true), { ok: true });
  assert.deepEqual(await b.session.join(false), { ok: true });
  assert.deepEqual(await c.session.join(true), { ok: true });
  await tick();

  for (const peer of [a, b, c]) {
    assert.equal(peer.session.getParticipants().length, 3);
    assert.deepEqual(peer.errors, []);
  }

  const audio = new TextEncoder().encode('synthetic-audio-frame-a');
  const video = new TextEncoder().encode('synthetic-video-frame-b');
  assert.equal(a.session.sendFrame('audio', audio).ok, true);
  assert.equal(b.session.sendFrame('video', video).ok, true);
  await tick();

  assert.equal(b.received.length, 1);
  assert.equal(b.received[0].from, 'user-a');
  assert.equal(b.received[0].kind, 'audio');
  assert.equal(new TextDecoder().decode(b.received[0].plaintext), 'synthetic-audio-frame-a');

  assert.equal(c.received.length, 2);
  const fromB = c.received.find((frame) => frame.from === 'user-b');
  assert.equal(new TextDecoder().decode(fromB.plaintext), 'synthetic-video-frame-b');

  const frameMessages = hub.relayed.filter((message) => message.kind === 'group_frame');
  assert.equal(frameMessages.length, 2);
  for (const message of frameMessages) {
    assert.deepEqual(Object.keys(message.payload).sort(), ['epoch', 'frame', 'kind']);
    const wire = JSON.stringify(message);
    assert.equal(wire.includes('synthetic-audio-frame-a'), false);
    assert.equal(wire.includes('synthetic-video-frame-b'), false);
    assert.match(message.payload.frame, /^[A-Za-z0-9+/]+={0,2}$/);
  }

  const keyMessages = hub.relayed.filter((message) => message.kind === 'group_key');
  assert.ok(keyMessages.length >= 4);
  for (const message of keyMessages) {
    assert.deepEqual(Object.keys(message.payload).sort(), ['envelope', 'epoch', 'to']);
    assert.equal(message.payload.envelope.length, 80);
  }

  assert.equal(a.sas.at(-1).value, b.sas.at(-1).value);
  assert.equal(b.sas.at(-1).value, c.sas.at(-1).value);

  await Promise.all([a.session.leave(), b.session.leave(), c.session.leave()]);
});

test('group call session: tampered and replayed frames are rejected', async () => {
  const hub = createHub();
  const a = makeSession(hub, 'user-a');
  const b = makeSession(hub, 'user-b');
  await a.session.join(false);
  await b.session.join(false);
  await tick();

  const plaintext = new TextEncoder().encode('synthetic-cardio-frame');
  assert.equal(a.session.sendFrame('audio', plaintext).ok, true);
  await tick();
  assert.equal(b.received.length, 1);

  const sent = hub.relayed.filter((message) => message.kind === 'group_frame').at(-1);
  assert.ok(sent);

  hub.deliver('user-b', sent);
  await tick();
  assert.equal(b.received.length, 1);
  assert.ok(b.session.getStats().rejectedFrames >= 1);
  assert.ok(b.errors.includes('GROUP_FRAME_REPLAY'));

  hub.hold((message) => message.kind === 'group_frame' && message.from === 'user-a');
  assert.equal(a.session.sendFrame('audio', new TextEncoder().encode('synthetic-second-frame')).ok, true);
  await tick();
  const fresh = hub.relayed.filter((message) => message.kind === 'group_frame').at(-1);
  assert.notEqual(fresh.payload.frame, sent.payload.frame);

  const tampered = JSON.parse(JSON.stringify(fresh));
  const bytes = Array.from(atob(tampered.payload.frame), (char) => char.charCodeAt(0));
  bytes[bytes.length - 1] ^= 0x01;
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  tampered.payload.frame = btoa(binary);

  const rejectedBefore = b.session.getStats().rejectedFrames;
  hub.deliver('user-b', tampered);
  await tick();
  assert.equal(b.received.length, 1);
  assert.ok(b.session.getStats().rejectedFrames > rejectedBefore);
  assert.ok(b.errors.includes('GROUP_FRAME_AUTH_FAILED'));

  assert.equal(a.session.sendFrame('video', new Uint8Array(0)).ok, true);
  assert.equal(a.session.sendFrame('video', 'plain-text').ok, false);

  await Promise.all([a.session.leave(), b.session.leave()]);
});

test('group call session: leave rotates epoch and old-epoch frames are rejected', async () => {
  const hub = createHub();
  const a = makeSession(hub, 'user-a');
  const b = makeSession(hub, 'user-b');
  const c = makeSession(hub, 'user-c');
  await a.session.join(false);
  await b.session.join(false);
  await c.session.join(false);
  await tick();
  assert.equal(a.session.getParticipants().length, 3);

  assert.equal(a.session.sendFrame('audio', new TextEncoder().encode('epoch-one-frame')).ok, true);
  await tick();
  const epochOne = hub.relayed.filter((message) => message.kind === 'group_frame').at(-1);
  assert.equal(epochOne.payload.epoch, 1);
  assert.equal(b.received.length, 1);

  await c.session.leave();
  await tick();
  assert.equal(c.session.getState(), 'ended');
  assert.equal(a.session.getEpoch(), 2);
  assert.equal(b.session.getEpoch(), 2);
  assert.equal(a.session.getParticipants().length, 2);
  assert.equal(b.session.getParticipants().length, 2);

  const receivedBefore = b.received.length;
  const rejectedBefore = b.session.getStats().rejectedFrames;
  hub.deliver('user-b', epochOne);
  await tick();
  assert.equal(b.received.length, receivedBefore);
  assert.ok(b.session.getStats().rejectedFrames > rejectedBefore);

  assert.equal(a.session.sendFrame('audio', new TextEncoder().encode('epoch-two-frame')).ok, true);
  await tick();
  assert.equal(b.received.length, receivedBefore + 1);
  assert.equal(new TextDecoder().decode(b.received.at(-1).plaintext), 'epoch-two-frame');
  assert.equal(b.received.at(-1).epoch, 2);

  assert.deepEqual(a.errors, []);
  assert.deepEqual(b.errors, []);

  await Promise.all([a.session.leave(), b.session.leave()]);
});

test('group call session: newcomer joins an existing call at the rotated epoch', async () => {
  const hub = createHub();
  const a = makeSession(hub, 'user-a');
  const b = makeSession(hub, 'user-b');
  const c = makeSession(hub, 'user-c');
  await a.session.join(false);
  await b.session.join(false);
  await c.session.join(false);
  await tick();
  await c.session.leave();
  await tick();
  assert.equal(a.session.getEpoch(), 2);

  const d = makeSession(hub, 'user-d');
  assert.deepEqual(await d.session.join(true), { ok: true });
  await tick();
  assert.equal(d.session.getEpoch(), 2);
  assert.equal(d.session.getParticipants().length, 3);
  assert.deepEqual(d.errors, []);

  assert.equal(a.session.sendFrame('audio', new TextEncoder().encode('for-newcomer')).ok, true);
  await tick();
  assert.equal(d.received.length, 1);
  assert.equal(new TextDecoder().decode(d.received[0].plaintext), 'for-newcomer');

  assert.equal(d.session.sendFrame('video', new TextEncoder().encode('from-newcomer')).ok, true);
  await tick();
  const fromD = a.received.find((frame) => frame.from === 'user-d');
  assert.ok(fromD);
  assert.equal(new TextDecoder().decode(fromD.plaintext), 'from-newcomer');

  await Promise.all([a.session.leave(), b.session.leave(), d.session.leave()]);
});

test('group call session: corrupted sender key is reported and does not poison the receiver', async () => {
  const hub = createHub();
  const a = makeSession(hub, 'user-a');
  const b = makeSession(hub, 'user-b');
  await a.session.join(false);
  hub.hold((message) => message.kind === 'group_key' && message.to === 'user-b');
  await b.session.join(false);
  await tick();
  assert.equal(b.session.getParticipants().length, 2);

  const genuine = hub.relayed.filter((message) => message.kind === 'group_key' && message.to === 'user-b').at(-1);
  assert.ok(genuine);
  const tampered = JSON.parse(JSON.stringify(genuine));
  tampered.payload.envelope = btoa(String.fromCharCode(...new Uint8Array(60)));
  hub.deliver('user-b', tampered);
  await tick();
  assert.equal(b.errors.filter((code) => code === 'GROUP_KEY_UNWRAP_FAILED').length, 1);

  hub.deliver('user-b', genuine);
  await tick();
  assert.equal(a.session.sendFrame('audio', new TextEncoder().encode('after-corrupt-key')).ok, true);
  await tick();
  assert.equal(b.received.length, 1);
  assert.equal(new TextDecoder().decode(b.received[0].plaintext), 'after-corrupt-key');

  await Promise.all([a.session.leave(), b.session.leave()]);
});

test('group call session: веб объявляет mesh-фолбэк и считает mesh-участника в SAS без sender-ключа', async () => {
  const hub = createHub();
  const a = makeSession(hub, 'user-a');
  assert.deepEqual(await a.session.join(false), { ok: true });
  const joinEmit = hub.relayed.find((m) => m.kind === 'group_join' && m.from === 'user-a');
  assert.equal(joinEmit.payload.transport, 'frame');
  assert.equal(joinEmit.payload.mesh, true);
  const sasBefore = a.sas[a.sas.length - 1].value;

  const mobileKey = Buffer.alloc(32, 7).toString('base64');
  const mobileSocket = hub.makeSocket('user-m');
  mobileSocket.emit('call:group', {
    chatId: CHAT,
    callId: CALL,
    kind: 'group_join',
    payload: { pub: mobileKey, video: false, transport: 'mesh', mesh: false },
  });
  await tick();
  let list = a.participants[a.participants.length - 1];
  const mobile = list.find((entry) => entry.userId === 'user-m');
  assert.ok(mobile);
  assert.equal(mobile.transport, 'mesh');
  assert.equal(mobile.meshCapable, false);
  assert.notEqual(a.sas[a.sas.length - 1].value, sasBefore);
  assert.equal(
    hub.relayed.filter((m) => m.kind === 'group_key' && m.to === 'user-m').length,
    0
  );

  const rtc = await a.session.sendRtc('user-m', 'offer', { sdp: { type: 'offer', sdp: 'v=0' } });
  assert.deepEqual(rtc, { ok: true });
  const sent = hub.relayed.find((m) => m.kind === 'group_rtc');
  assert.ok(sent);
  assert.equal(sent.to, 'user-m');
  assert.deepEqual(JSON.parse(sent.payload.data), { sdp: { type: 'offer', sdp: 'v=0' } });

  await a.session.leave();
});

test('group call session: server rejection fails the join cleanly', async () => {
  const errors = [];
  const states = [];
  const session = createGroupCallSession({
    socket: {
      emit(event, payload, cb) {
        assert.equal(event, 'call:group');
        assert.equal(payload.kind, 'group_join');
        cb({ error: 'forbidden' });
      },
      on() {},
      off() {},
    },
    chatId: CHAT,
    callId: CALL,
    myUserId: 'user-x',
    onError: (code) => errors.push(code),
    onState: (state) => states.push(state),
  });

  assert.deepEqual(await session.join(false), { ok: false, error: 'forbidden' });
  assert.equal(session.getState(), 'failed');
  assert.deepEqual(errors, ['GROUP_JOIN_FAILED']);
  assert.deepEqual(states, ['joining', 'failed']);
  assert.equal(session.sendFrame('audio', new Uint8Array([1, 2, 3])).ok, false);
  await session.leave();
});
