jest.mock('./directTransfer', () => ({
  sendDirectFile: jest.fn(async (native, connectionId) => ({ bytes: 42, connectionId })),
  receiveDirectFile: jest.fn(async ({ connectionId }) => ({ traceId: 't', report: { transferred: {}, connectionId } })),
}));

const { sendDirectFile, receiveDirectFile } = require('./directTransfer');
const { startSenderLink, startReceiverLink } = require('./directSession');

function fakeEmitter() {
  const listeners = {};
  return {
    addListener(event, handler) {
      (listeners[event] = listeners[event] || []).push(handler);
      return {
        remove() {
          listeners[event] = (listeners[event] || []).filter((fn) => fn !== handler);
        },
      };
    },
    emit(event, payload) {
      (listeners[event] || []).slice().forEach((fn) => fn(payload));
    },
  };
}

function fakeNative() {
  return {
    startDiscovery: jest.fn(async () => true),
    listen: jest.fn(async () => 8988),
    connectSocket: jest.fn(async () => 'conn-1'),
    connect: jest.fn(async () => true),
    invite: jest.fn(async () => true),
    respondInvitation: jest.fn(),
  };
}

const prepared = { traceId: 'tr-1', path: '/tmp/x.bin', manifest: { chats: 1 }, cleanup: jest.fn() };

describe('directSession sender', () => {
  beforeEach(() => jest.clearAllMocks());

  test('Android group owner listens and sends over the incoming socket', async () => {
    const native = fakeNative();
    const emitter = fakeEmitter();
    const link = startSenderLink({ native, platform: 'android', prepared, emitter });
    expect(native.startDiscovery).toHaveBeenCalled();
    emitter.emit('onConnection', { connected: true, isGroupOwner: true });
    await Promise.resolve();
    await Promise.resolve();
    expect(native.listen).toHaveBeenCalledWith(8988);
    emitter.emit('onIncomingConnection', { connectionId: 'inc-9' });
    const result = await link.promise;
    expect(sendDirectFile).toHaveBeenCalledWith(native, 'inc-9', prepared);
    expect(result.bytes).toBe(42);
  });

  test('Android group client connects to the group owner address and sends', async () => {
    const native = fakeNative();
    const emitter = fakeEmitter();
    const link = startSenderLink({ native, platform: 'android', prepared, emitter });
    emitter.emit('onConnection', { connected: true, isGroupOwner: false });
    const result = await link.promise;
    expect(native.connectSocket).toHaveBeenCalledWith('192.168.49.1', 8988);
    expect(sendDirectFile).toHaveBeenCalledWith(native, 'conn-1', prepared);
    expect(result.connectionId).toBe('conn-1');
  });

  test('iOS waits for explicit confirmation before sending to the invited peer', async () => {
    const native = fakeNative();
    const emitter = fakeEmitter();
    const onInvitation = jest.fn();
    const link = startSenderLink({ native, platform: 'ios', prepared, emitter, onInvitation });
    emitter.emit('onInvitation', { peer: 'iPhone-2' });
    expect(onInvitation).toHaveBeenCalledWith('iPhone-2');
    expect(native.respondInvitation).not.toHaveBeenCalled();
    link.confirmInvitation(true);
    expect(native.respondInvitation).toHaveBeenCalledWith(true);
    emitter.emit('onConnection', { peer: 'iPhone-2', state: 'connecting' });
    expect(sendDirectFile).not.toHaveBeenCalled();
    emitter.emit('onConnection', { peer: 'iPhone-2', state: 'connected' });
    await link.promise;
    expect(sendDirectFile).toHaveBeenCalledWith(native, 'iPhone-2', prepared);
  });

  test('rejecting an iOS invitation ends the link without transfer', async () => {
    const native = fakeNative();
    const emitter = fakeEmitter();
    const link = startSenderLink({ native, platform: 'ios', prepared, emitter });
    emitter.emit('onInvitation', { peer: 'iPhone-2' });
    link.confirmInvitation(false);
    await expect(link.promise).rejects.toThrow('Приглашение отклонено');
    expect(sendDirectFile).not.toHaveBeenCalled();
  });
});

describe('directSession receiver', () => {
  beforeEach(() => jest.clearAllMocks());

  test('Android receiver discovers peers, connects and receives', async () => {
    const native = fakeNative();
    const emitter = fakeEmitter();
    const statuses = [];
    const link = startReceiverLink({
      native,
      platform: 'android',
      qrValue: 'medchat-direct://v1?k=x',
      destPath: '/cache/a.bin',
      emitter,
      onStatus: (value) => statuses.push(value),
    });
    emitter.emit('onPeers', { peers: [{ id: 'aa:bb', name: 'Old phone' }, { id: '' }] });
    link.connectToPeer('aa:bb');
    expect(native.connect).toHaveBeenCalledWith('aa:bb');
    emitter.emit('onConnection', { connected: true, isGroupOwner: false });
    const result = await link.promise;
    expect(native.connectSocket).toHaveBeenCalledWith('192.168.49.1', 8988);
    expect(receiveDirectFile).toHaveBeenCalledWith({
      native,
      connectionId: 'conn-1',
      qrValue: 'medchat-direct://v1?k=x',
      destPath: '/cache/a.bin',
    });
    expect(result.report.connectionId).toBe('conn-1');
    expect(statuses).toContain('peers');
  });

  test('iOS receiver invites the chosen peer and receives over the session', async () => {
    const native = fakeNative();
    const emitter = fakeEmitter();
    const link = startReceiverLink({
      native,
      platform: 'ios',
      qrValue: 'medchat-direct://v1?k=x',
      destPath: '/cache/b.bin',
      emitter,
    });
    link.connectToPeer('Old iPhone');
    expect(native.invite).toHaveBeenCalledWith('Old iPhone');
    emitter.emit('onConnection', { peer: 'Old iPhone', state: 'connected' });
    await link.promise;
    expect(receiveDirectFile).toHaveBeenCalledWith({
      native,
      connectionId: 'Old iPhone',
      qrValue: 'medchat-direct://v1?k=x',
      destPath: '/cache/b.bin',
    });
  });
});
