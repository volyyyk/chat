'use strict';

const http = require('http');
const { Server } = require('socket.io');
const { io: ioClient } = require('socket.io-client');

const { registerCallSignaling, validateCallSignal } = require('../src/services/callSignaling');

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
