'use strict';

const http = require('http');
const { Server } = require('socket.io');
const { io: ioClient } = require('socket.io-client');

const {
  registerCallSignaling,
  validateCallSignal,
  registerGroupCallSignaling,
  validateGroupSignal,
} = require('../src/services/callSignaling');

const PUB = 'A'.repeat(43) + '=';
const CALL_ID = 'call_12345678';

function makeSocket() {
  const rooms = new Set();
  const handlers = new Map();
  return {
    user: { id: 'user-a' },
    rooms,
    on(event, handler) {
      handlers.set(event, handler);
    },
    to(room) {
      return {
        emit: (event, payload) => socketRelay(room, event, payload),
      };
    },
    trigger(event, payload, cb) {
      return handlers.get(event)(payload, cb);
    },
  };
}

let relayCalls = [];
function socketRelay(room, event, payload) {
  relayCalls.push({ room, event, payload });
}

const resolverOk = async () => ({ id: 'chat-uuid-1', chatId: 'chat-abc' });
const resolverDenied = async () => null;
const limiterOk = { track: async () => true };
const limiterOff = { track: async () => false };

function call(sock, payload) {
  return new Promise((resolve) => {
    sock.trigger('call:signal', payload, resolve);
  });
}

beforeEach(() => {
  relayCalls = [];
});

test('validateCallSignal accepts invite and strips nothing it should keep', () => {
  const res = validateCallSignal({
    chatId: 'chat-abc',
    callId: CALL_ID,
    to: 'user-b',
    kind: 'invite',
    payload: { sdp: 'v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\n', pub: PUB, video: true },
  });
  expect(res.ok).toBe(true);
  expect(res.value.payload).toEqual({
    sdp: 'v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\n',
    pub: PUB,
    video: true,
  });
});

test('validateCallSignal rejects unknown kinds, extra fields and oversized SDP', () => {
  expect(validateCallSignal({ chatId: 'chat-abc', callId: CALL_ID, kind: 'message', payload: {} }).ok).toBe(false);
  expect(
    validateCallSignal({
      chatId: 'chat-abc',
      callId: CALL_ID,
      kind: 'hangup',
      payload: { sdp: 'sneaky' },
    }).ok
  ).toBe(false);
  expect(
    validateCallSignal({
      chatId: 'chat-abc',
      callId: CALL_ID,
      kind: 'invite',
      payload: { sdp: 'x'.repeat(30000), pub: PUB, video: false },
    }).ok
  ).toBe(false);
  expect(
    validateCallSignal({
      chatId: 'chat-abc',
      callId: CALL_ID,
      kind: 'ice',
      payload: { candidate: { candidate: 'candidate:1', sdpMid: '0', sdpMLineIndex: 0, evil: 1 } },
    }).ok
  ).toBe(false);
  expect(
    validateCallSignal({
      chatId: 'chat-abc',
      callId: CALL_ID,
      kind: 'invite',
      payload: { sdp: 'short', pub: PUB, video: false },
    }).ok
  ).toBe(false);
});

test('validateCallSignal принимает флаг e2ee и отклоняет небулево значение', () => {
  const sdp = 'v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\n';
  const withFlag = validateCallSignal({
    chatId: 'chat-abc',
    callId: CALL_ID,
    to: 'user-b',
    kind: 'accept',
    payload: { sdp, pub: PUB, e2ee: false },
  });
  expect(withFlag.ok).toBe(true);
  expect(withFlag.value.payload).toEqual({ sdp, pub: PUB, e2ee: false });

  const omitted = validateCallSignal({
    chatId: 'chat-abc',
    callId: CALL_ID,
    to: 'user-b',
    kind: 'accept',
    payload: { sdp, pub: PUB },
  });
  expect(omitted.ok).toBe(true);
  expect(omitted.value.payload).toEqual({ sdp, pub: PUB });

  const bad = validateCallSignal({
    chatId: 'chat-abc',
    callId: CALL_ID,
    to: 'user-b',
    kind: 'invite',
    payload: { sdp, pub: PUB, video: false, e2ee: 'yes' },
  });
  expect(bad.ok).toBe(false);
});

test('registerCallSignaling relays to the chat room only for members', async () => {
  const sock = makeSocket();
  sock.rooms.add('chat:chat-abc');
  registerCallSignaling({
    socket: sock,
    resolveChatAccess: resolverOk,
    wsRateLimiter: limiterOk,
    logger: { warn() {} },
  });
  const res = await call(sock, {
    chatId: 'chat-abc',
    callId: CALL_ID,
    to: 'user-b',
    kind: 'hangup',
    payload: {},
  });
  expect(res).toEqual({ ok: true });
  expect(relayCalls).toEqual([
    {
      room: 'chat:chat-abc',
      event: 'call:signal',
      payload: { chatId: 'chat-abc', callId: CALL_ID, kind: 'hangup', payload: {}, from: 'user-a', to: 'user-b' },
    },
  ]);
});

test('registerCallSignaling denies sockets that did not join the chat room', async () => {
  const sock = makeSocket();
  registerCallSignaling({ socket: sock, resolveChatAccess: resolverOk, wsRateLimiter: limiterOk });
  const res = await call(sock, { chatId: 'chat-abc', callId: CALL_ID, kind: 'hangup', payload: {} });
  expect(res).toEqual({ error: 'forbidden' });
  expect(relayCalls).toEqual([]);
});

test('registerCallSignaling denies when the membership check fails and applies rate limit', async () => {
  const denied = makeSocket();
  denied.rooms.add('chat:chat-abc');
  registerCallSignaling({ socket: denied, resolveChatAccess: resolverDenied, wsRateLimiter: limiterOk });
  expect(await call(denied, { chatId: 'chat-abc', callId: CALL_ID, kind: 'hangup', payload: {} })).toEqual({
    error: 'forbidden',
  });

  const limited = makeSocket();
  limited.rooms.add('chat:chat-abc');
  registerCallSignaling({ socket: limited, resolveChatAccess: resolverOk, wsRateLimiter: limiterOff });
  expect(await call(limited, { chatId: 'chat-abc', callId: CALL_ID, kind: 'hangup', payload: {} })).toEqual({
    error: 'rate_limited',
  });
  expect(relayCalls).toEqual([]);
});

test('two real socket.io clients exchange a call invite through the server handler', async () => {
  const httpServer = http.createServer();
  const io = new Server(httpServer);
  const received = [];
  io.use((socket, next) => {
    socket.user = { id: socket.handshake.auth.user };
    next();
  });
  io.on('connection', (socket) => {
    socket.on('joinChat', async (chatId, cb) => {
      socket.join('chat:' + chatId);
      if (typeof cb === 'function') cb({ ok: true });
    });
    registerCallSignaling({ socket, resolveChatAccess: resolverOk, wsRateLimiter: limiterOk });
  });
  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${httpServer.address().port}`;
  const connect = (user) =>
    new Promise((resolve) => {
      const s = ioClient(url, { auth: { user }, transports: ['websocket'], reconnection: false });
      s.on('connect', () => resolve(s));
    });
  const a = await connect('user-a');
  const b = await connect('user-b');
  const c = await connect('user-c');
  await new Promise((r) => a.emit('joinChat', 'chat-abc', r));
  await new Promise((r) => b.emit('joinChat', 'chat-abc', r));
  b.on('call:signal', (msg) => received.push({ who: 'b', msg }));
  c.on('call:signal', (msg) => received.push({ who: 'c', msg }));
  const ack = await new Promise((resolve) =>
    a.emit(
      'call:signal',
      {
        chatId: 'chat-abc',
        callId: CALL_ID,
        to: 'user-b',
        kind: 'invite',
        payload: { sdp: 'v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\n', pub: PUB, video: false },
      },
      resolve
    )
  );
  expect(ack).toEqual({ ok: true });
  await new Promise((r) => setTimeout(r, 150));
  expect(received).toHaveLength(1);
  expect(received[0].who).toBe('b');
  expect(received[0].msg).toMatchObject({ from: 'user-a', kind: 'invite', callId: CALL_ID });
  a.close();
  b.close();
  c.close();
  await new Promise((r) => io.close(r));
});

const ENVELOPE = 'B'.repeat(80);
const FRAME = 'C'.repeat(64);

function groupCall(sock, payload) {
  return new Promise((resolve) => {
    sock.trigger('call:group', payload, resolve);
  });
}

test('validateGroupSignal accepts join, peer, key, frame and leave and strips recipient into top-level to', () => {
  const join = validateGroupSignal({
    chatId: 'chat-abc',
    callId: CALL_ID,
    kind: 'group_join',
    payload: { pub: PUB, video: true },
  });
  expect(join).toEqual({
    ok: true,
    value: {
      chatId: 'chat-abc',
      callId: CALL_ID,
      to: null,
      kind: 'group_join',
      payload: { pub: PUB, video: true },
    },
  });

  const leave = validateGroupSignal({ chatId: 'chat-abc', callId: CALL_ID, kind: 'group_leave', payload: {} });
  expect(leave.ok).toBe(true);
  expect(leave.value.to).toBeNull();

  const peer = validateGroupSignal({
    chatId: 'chat-abc',
    callId: CALL_ID,
    to: 'user-b',
    kind: 'group_peer',
    payload: { pub: PUB, epoch: 3 },
  });
  expect(peer.ok).toBe(true);
  expect(peer.value.to).toBe('user-b');
  expect(peer.value.payload).toEqual({ pub: PUB, video: false, epoch: 3 });

  const key = validateGroupSignal({
    chatId: 'chat-abc',
    callId: CALL_ID,
    to: 'user-b',
    kind: 'group_key',
    payload: { epoch: 2, to: 'user-b', envelope: ENVELOPE },
  });
  expect(key.ok).toBe(true);
  expect(key.value.to).toBe('user-b');
  expect(key.value.payload).toEqual({ epoch: 2, to: 'user-b', envelope: ENVELOPE });

  const frame = validateGroupSignal({
    chatId: 'chat-abc',
    callId: CALL_ID,
    kind: 'group_frame',
    payload: { epoch: 2, kind: 'audio', frame: FRAME },
  });
  expect(frame.ok).toBe(true);
  expect(frame.value.payload).toEqual({ epoch: 2, kind: 'audio', frame: FRAME });
});

test('validateGroupSignal rejects plaintext fields, bad epochs, bad keys and oversized frames', () => {
  const base = { chatId: 'chat-abc', callId: CALL_ID, kind: 'group_frame' };
  expect(validateGroupSignal({ ...base, payload: { epoch: 1, kind: 'audio', frame: FRAME, text: 'hi' } }).ok).toBe(false);
  expect(validateGroupSignal({ ...base, payload: { epoch: -1, kind: 'audio', frame: FRAME } }).ok).toBe(false);
  expect(validateGroupSignal({ ...base, payload: { epoch: 1.5, kind: 'audio', frame: FRAME } }).ok).toBe(false);
  expect(validateGroupSignal({ ...base, payload: { epoch: 1, kind: 'text', frame: FRAME } }).ok).toBe(false);
  expect(validateGroupSignal({ ...base, payload: { epoch: 1, kind: 'audio', frame: 'not*base64' } }).ok).toBe(false);
  expect(validateGroupSignal({ ...base, payload: { epoch: 1, kind: 'audio', frame: 'C'.repeat(32) } }).ok).toBe(false);
  expect(
    validateGroupSignal({ ...base, payload: { epoch: 1, kind: 'audio', frame: 'C'.repeat(131076) } }).ok
  ).toBe(false);

  const keyWithoutTopTo = validateGroupSignal({
    chatId: 'chat-abc',
    callId: CALL_ID,
    kind: 'group_key',
    payload: { epoch: 1, to: 'user-b', envelope: ENVELOPE },
  });
  expect(keyWithoutTopTo.ok).toBe(true);
  expect(keyWithoutTopTo.value.to).toBe('user-b');
  const keyMismatchedTopTo = validateGroupSignal({
    chatId: 'chat-abc',
    callId: CALL_ID,
    to: 'user-c',
    kind: 'group_key',
    payload: { epoch: 1, to: 'user-b', envelope: ENVELOPE },
  });
  expect(keyMismatchedTopTo.ok).toBe(true);
  expect(keyMismatchedTopTo.value.to).toBe('user-b');
  expect(
    validateGroupSignal({
      chatId: 'chat-abc',
      callId: CALL_ID,
      kind: 'group_key',
      payload: { epoch: 1, envelope: ENVELOPE },
    }).ok
  ).toBe(false);
  expect(
    validateGroupSignal({
      chatId: 'chat-abc',
      callId: CALL_ID,
      to: 'user-b',
      kind: 'group_key',
      payload: { epoch: 1, to: 'user-b', envelope: 'B'.repeat(79) },
    }).ok
  ).toBe(false);
  expect(
    validateGroupSignal({
      chatId: 'chat-abc',
      callId: CALL_ID,
      kind: 'group_join',
      payload: { pub: 'short', video: false },
    }).ok
  ).toBe(false);
  expect(
    validateGroupSignal({ chatId: 'chat-abc', callId: CALL_ID, kind: 'group_leave', payload: {}, to: 'user-b' }).ok
  ).toBe(false);
  expect(validateGroupSignal({ chatId: 'chat-abc', callId: CALL_ID, kind: 'group_nope', payload: {} }).ok).toBe(false);
  expect(
    validateGroupSignal({ chatId: 'chat-abc', callId: CALL_ID, kind: 'group_key', payload: { epoch: 1, to: 'user-b', envelope: ENVELOPE, text: 'x' } }).ok
  ).toBe(false);
});

test('registerGroupCallSignaling relays to the chat room with sender identity only for members within rate limit', async () => {
  const sock = makeSocket();
  sock.rooms.add('chat:chat-abc');
  registerGroupCallSignaling({
    socket: sock,
    resolveChatAccess: resolverOk,
    wsRateLimiter: limiterOk,
    logger: { warn() {} },
  });
  const res = await groupCall(sock, {
    chatId: 'chat-abc',
    callId: CALL_ID,
    to: 'user-b',
    kind: 'group_key',
    payload: { epoch: 2, to: 'user-b', envelope: ENVELOPE },
  });
  expect(res).toEqual({ ok: true });
  expect(relayCalls).toEqual([
    {
      room: 'chat:chat-abc',
      event: 'call:group',
      payload: {
        chatId: 'chat-abc',
        callId: CALL_ID,
        kind: 'group_key',
        payload: { epoch: 2, to: 'user-b', envelope: ENVELOPE },
        from: 'user-a',
        to: 'user-b',
      },
    },
  ]);

  relayCalls = [];
  const outsider = makeSocket();
  registerGroupCallSignaling({ socket: outsider, resolveChatAccess: resolverOk, wsRateLimiter: limiterOk });
  expect(
    await groupCall(outsider, { chatId: 'chat-abc', callId: CALL_ID, kind: 'group_join', payload: { pub: PUB, video: false } })
  ).toEqual({ error: 'forbidden' });

  const limited = makeSocket();
  limited.rooms.add('chat:chat-abc');
  registerGroupCallSignaling({ socket: limited, resolveChatAccess: resolverOk, wsRateLimiter: limiterOff });
  expect(
    await groupCall(limited, { chatId: 'chat-abc', callId: CALL_ID, kind: 'group_join', payload: { pub: PUB, video: false } })
  ).toEqual({ error: 'rate_limited' });

  const anonymous = makeSocket();
  anonymous.user = null;
  anonymous.rooms.add('chat:chat-abc');
  registerGroupCallSignaling({ socket: anonymous, resolveChatAccess: resolverOk, wsRateLimiter: limiterOk });
  expect(
    await groupCall(anonymous, { chatId: 'chat-abc', callId: CALL_ID, kind: 'group_join', payload: { pub: PUB, video: false } })
  ).toEqual({ error: 'unauthorized' });
  expect(relayCalls).toEqual([]);
});

test('two real socket.io clients relay a group join and an addressed sender key', async () => {
  const httpServer = http.createServer();
  const io = new Server(httpServer);
  const received = [];
  io.use((socket, next) => {
    socket.user = { id: socket.handshake.auth.user };
    next();
  });
  io.on('connection', (socket) => {
    socket.on('joinChat', async (chatId, cb) => {
      socket.join('chat:' + chatId);
      if (typeof cb === 'function') cb({ ok: true });
    });
    registerGroupCallSignaling({ socket, resolveChatAccess: resolverOk, wsRateLimiter: limiterOk });
  });
  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${httpServer.address().port}`;
  const connect = (user) =>
    new Promise((resolve) => {
      const s = ioClient(url, { auth: { user }, transports: ['websocket'], reconnection: false });
      s.on('connect', () => resolve(s));
    });
  const a = await connect('user-a');
  const b = await connect('user-b');
  await new Promise((r) => a.emit('joinChat', 'chat-abc', r));
  await new Promise((r) => b.emit('joinChat', 'chat-abc', r));
  a.on('call:group', (msg) => received.push({ who: 'a', msg }));
  b.on('call:group', (msg) => received.push({ who: 'b', msg }));

  const joinAck = await new Promise((resolve) =>
    a.emit('call:group', { chatId: 'chat-abc', callId: CALL_ID, kind: 'group_join', payload: { pub: PUB, video: true } }, resolve)
  );
  expect(joinAck).toEqual({ ok: true });
  const keyAck = await new Promise((resolve) =>
    a.emit(
      'call:group',
      {
        chatId: 'chat-abc',
        callId: CALL_ID,
        to: 'user-b',
        kind: 'group_key',
        payload: { epoch: 2, to: 'user-b', envelope: ENVELOPE },
      },
      resolve
    )
  );
  expect(keyAck).toEqual({ ok: true });
  await new Promise((r) => setTimeout(r, 150));
  expect(received.map((item) => item.who)).toEqual(['b', 'b']);
  expect(received[0].msg).toMatchObject({ from: 'user-a', kind: 'group_join', to: null });
  expect(received[1].msg).toMatchObject({ from: 'user-a', to: 'user-b', kind: 'group_key', payload: { epoch: 2 } });

  a.close();
  b.close();
  await new Promise((r) => io.close(r));
});

test('validateGroupSignal accepts a minimal empty encrypted group frame', () => {
  const minimalFrame = Buffer.alloc(1 + 4 + 12 + 16).toString('base64');
  expect(minimalFrame).toHaveLength(44);
  const accepted = validateGroupSignal({
    chatId: 'chat-abc',
    callId: CALL_ID,
    to: 'user-b',
    kind: 'group_frame',
    payload: { epoch: 1, kind: 'audio', frame: minimalFrame },
  });
  expect(accepted.ok).toBe(true);
  expect(accepted.value).toMatchObject({
    to: null,
    kind: 'group_frame',
    payload: { epoch: 1, kind: 'audio', frame: minimalFrame },
  });

  const truncated = validateGroupSignal({
    chatId: 'chat-abc',
    callId: CALL_ID,
    to: 'user-b',
    kind: 'group_frame',
    payload: { epoch: 1, kind: 'audio', frame: Buffer.alloc(32).toString('base64') },
  });
  expect(truncated).toEqual({ ok: false, error: 'bad_frame' });
});

test('validateGroupSignal принимает mesh-транспорт и group_rtc (SDP/ICE) и отклоняет лишнее', () => {
  const join = validateGroupSignal({
    chatId: 'chat-abc',
    callId: CALL_ID,
    kind: 'group_join',
    payload: { pub: PUB, video: false, transport: 'mesh' },
  });
  expect(join.ok).toBe(true);
  expect(join.value.payload).toEqual({ pub: PUB, video: false, transport: 'mesh' });

  const peer = validateGroupSignal({
    chatId: 'chat-abc',
    callId: CALL_ID,
    to: 'user-b',
    kind: 'group_peer',
    payload: { pub: PUB, epoch: 1, transport: 'mesh' },
  });
  expect(peer.ok).toBe(true);
  expect(peer.value.to).toBe('user-b');
  expect(peer.value.payload).toEqual({ pub: PUB, video: false, epoch: 1, transport: 'mesh' });

  const badTransport = validateGroupSignal({
    chatId: 'chat-abc',
    callId: CALL_ID,
    kind: 'group_join',
    payload: { pub: PUB, video: false, transport: 'quic' },
  });
  expect(badTransport).toEqual({ ok: false, error: 'bad_payload' });

  const offer = validateGroupSignal({
    chatId: 'chat-abc',
    callId: CALL_ID,
    kind: 'group_rtc',
    payload: { to: 'user-b', type: 'offer', data: JSON.stringify({ sdp: 'v=0' }) },
  });
  expect(offer.ok).toBe(true);
  expect(offer.value.to).toBe('user-b');
  expect(offer.value.payload).toEqual({ to: 'user-b', type: 'offer', data: JSON.stringify({ sdp: 'v=0' }) });

  const ice = validateGroupSignal({
    chatId: 'chat-abc',
    callId: CALL_ID,
    kind: 'group_rtc',
    payload: { to: 'user-b', type: 'ice', data: '{"candidate":"..."}' },
  });
  expect(ice.ok).toBe(true);
  expect(ice.value.payload).toEqual({ to: 'user-b', type: 'ice', data: '{"candidate":"..."}' });

  expect(
    validateGroupSignal({ chatId: 'chat-abc', callId: CALL_ID, kind: 'group_rtc', payload: { to: 'user-b', type: 'bye', data: '{}' } })
  ).toEqual({ ok: false, error: 'bad_payload' });
  expect(
    validateGroupSignal({ chatId: 'chat-abc', callId: CALL_ID, kind: 'group_rtc', payload: { type: 'offer', data: '{}' } })
  ).toEqual({ ok: false, error: 'bad_recipient' });
  expect(
    validateGroupSignal({
      chatId: 'chat-abc',
      callId: CALL_ID,
      kind: 'group_rtc',
      payload: { to: 'user-b', type: 'offer', data: '{}', text: 'hi' },
    })
  ).toEqual({ ok: false, error: 'bad_payload' });

  const webJoin = validateGroupSignal({
    chatId: 'chat-abc',
    callId: CALL_ID,
    kind: 'group_join',
    payload: { pub: PUB, video: false, transport: 'frame', mesh: true },
  });
  expect(webJoin.ok).toBe(true);
  expect(webJoin.value.payload).toEqual({ pub: PUB, video: false, transport: 'frame', mesh: true });

  expect(
    validateGroupSignal({
      chatId: 'chat-abc',
      callId: CALL_ID,
      kind: 'group_peer',
      payload: { pub: PUB, epoch: 1, transport: 'frame', mesh: 'yes' },
    })
  ).toEqual({ ok: false, error: 'bad_payload' });
});

test('registerGroupCallSignaling релеит group_rtc в комнату чата с адресатом', async () => {
  const sock = makeSocket();
  sock.rooms.add('chat:chat-abc');
  registerGroupCallSignaling({
    socket: sock,
    resolveChatAccess: resolverOk,
    wsRateLimiter: limiterOk,
    logger: { warn() {} },
  });
  const data = JSON.stringify({ candidate: { candidate: 'candidate:1 1 udp 1 127.0.0.1 1 typ host' } });
  const res = await groupCall(sock, {
    chatId: 'chat-abc',
    callId: CALL_ID,
    kind: 'group_rtc',
    payload: { to: 'user-b', type: 'ice', data },
  });
  expect(res).toEqual({ ok: true });
  expect(relayCalls).toEqual([
    {
      room: 'chat:chat-abc',
      event: 'call:group',
      payload: {
        chatId: 'chat-abc',
        callId: CALL_ID,
        kind: 'group_rtc',
        payload: { to: 'user-b', type: 'ice', data },
        from: 'user-a',
        to: 'user-b',
      },
    },
  ]);
});
