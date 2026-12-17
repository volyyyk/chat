'use strict';

const { createGroupCallSfu } = require('../src/services/groupCallSfu');
const { validateGroupSignal, registerGroupCallSignaling } = require('../src/services/callSignaling');

const FRAME = 'C'.repeat(64);
const PUB = 'A'.repeat(43) + '=';

function makeSocket(id, userId) {
  const handlers = {};
  return {
    id,
    user: { id: userId },
    rooms: new Set(['chat:chat-1']),
    handlers,
    on(event, fn) {
      handlers[event] = fn;
    },
    once() {},
    to() {
      return { emit() {} };
    },
  };
}

function base(overrides = {}) {
  return {
    chatId: 'chat-1',
    callId: 'gcall_12345678',
    to: null,
    kind: 'group_join',
    payload: { pub: PUB, video: false },
    ...overrides,
  };
}

test('SFU routes encrypted frames only to subscribed participants of the room', () => {
  const sfu = createGroupCallSfu();
  sfu.join({ chatId: 'c1', callId: 'call_12345678', socketId: 's1', userId: 'u1', video: true });
  sfu.join({ chatId: 'c1', callId: 'call_12345678', socketId: 's2', userId: 'u2' });
  sfu.join({ chatId: 'c1', callId: 'call_12345678', socketId: 's3', userId: 'u3' });
  sfu.setSubscription({ chatId: 'c1', callId: 'call_12345678', socketId: 's2', audio: true, video: false });
  sfu.setSubscription({ chatId: 'c1', callId: 'call_12345678', socketId: 's3', audio: false, video: true });

  expect(sfu.routeFrame({ chatId: 'c1', callId: 'call_12345678', socketId: 's1', kind: 'audio' }).targets).toEqual(['s2']);
  expect(sfu.routeFrame({ chatId: 'c1', callId: 'call_12345678', socketId: 's1', kind: 'video' }).targets).toEqual(['s3']);
  expect(sfu.routeFrame({ chatId: 'c1', callId: 'call_12345678', socketId: 's2', kind: 'audio' }).targets).toEqual(['s1']);
  const stats = sfu.stats('c1', 'call_12345678');
  expect(stats.participants).toBe(3);
  expect(stats.framesRouted).toBe(3);
  expect(stats.framesDropped).toBe(0);
});

test('SFU drops frames when no subscriber exists and removes leaving sockets', () => {
  const sfu = createGroupCallSfu();
  sfu.join({ chatId: 'c1', callId: 'call_12345678', socketId: 's1', userId: 'u1' });
  expect(sfu.routeFrame({ chatId: 'c1', callId: 'call_12345678', socketId: 's1', kind: 'audio' })).toEqual({
    targets: [],
    dropped: 1,
  });
  sfu.join({ chatId: 'c1', callId: 'call_12345678', socketId: 's2', userId: 'u2' });
  expect(sfu.routeFrame({ chatId: 'c1', callId: 'call_12345678', socketId: 's1', kind: 'audio' }).targets).toEqual(['s2']);
  sfu.leave({ chatId: 'c1', callId: 'call_12345678', socketId: 's2' });
  expect(sfu.routeFrame({ chatId: 'c1', callId: 'call_12345678', socketId: 's1', kind: 'audio' }).targets).toEqual([]);
  sfu.removeSocket('s1');
  expect(sfu.stats('c1', 'call_12345678').participants).toBe(0);
});

test('group_subscribe validates boolean media flags', () => {
  const good = validateGroupSignal(base({ kind: 'group_subscribe', payload: { audio: true, video: false } }));
  expect(good.ok).toBe(true);
  expect(good.value.payload).toEqual({ audio: true, video: false });
  expect(validateGroupSignal(base({ kind: 'group_subscribe', payload: {} })).ok).toBe(false);
  expect(validateGroupSignal(base({ kind: 'group_subscribe', payload: { audio: 'yes' } })).ok).toBe(false);
});

test('call:group routes group_frame through SFU to subscribed sockets only', async () => {
  const sfu = createGroupCallSfu();
  const delivered = [];
  const access = async () => ({ id: 'chat-1' });
  const rate = { track: async () => true };
  const sockets = ['s1', 's2', 's3'].map((id, index) => {
    const sock = makeSocket(id, `u${index + 1}`);
    registerGroupCallSignaling({
      socket: sock,
      resolveChatAccess: access,
      wsRateLimiter: rate,
      sfu,
      deliver: (target, message) => delivered.push({ target, message }),
    });
    return sock;
  });
  const call = (sock, kind, payload) =>
    new Promise((resolve) => {
      sock.handlers['call:group'](
        { chatId: 'chat-1', callId: 'gcall_12345678', kind, payload },
        resolve
      );
    });

  await call(sockets[0], 'group_join', { pub: PUB, video: true });
  await call(sockets[1], 'group_join', { pub: PUB, video: false });
  await call(sockets[2], 'group_join', { pub: PUB, video: false });
  await call(sockets[1], 'group_subscribe', { audio: true, video: false });
  await call(sockets[2], 'group_subscribe', { audio: false, video: false });
  delivered.length = 0;
  const result = await call(sockets[0], 'group_frame', { epoch: 1, kind: 'audio', frame: FRAME });
  expect(result).toEqual({ ok: true, recipients: 1 });
  expect(delivered).toHaveLength(1);
  expect(delivered[0].target).toBe('s2');
  expect(delivered[0].message.payload.frame).toBe(FRAME);
});
