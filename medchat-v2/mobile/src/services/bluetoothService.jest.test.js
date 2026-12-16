const mockPlatform = { OS: 'android', Version: 34 };
const mockPermissions = { granted: true };
const mockState = { native: null };

jest.mock('react-native', () => ({
  Platform: mockPlatform,
  PermissionsAndroid: {
    PERMISSIONS: {
      BLUETOOTH_SCAN: 'android.permission.BLUETOOTH_SCAN',
      BLUETOOTH_CONNECT: 'android.permission.BLUETOOTH_CONNECT',
      BLUETOOTH_ADVERTISE: 'android.permission.BLUETOOTH_ADVERTISE',
      ACCESS_FINE_LOCATION: 'android.permission.ACCESS_FINE_LOCATION',
    },
    RESULTS: { GRANTED: 'granted', DENIED: 'denied' },
    requestMultiple: jest.fn(async (permissions) => Object.fromEntries(
      permissions.map((permission) => [permission, mockPermissions.granted ? 'granted' : 'denied']),
    )),
  },
}), { virtual: true });

jest.mock('../../modules/loomed-direct/src/index', () => ({
  getDirectNative: () => mockState.native,
  directEventEmitter: (native) => (native && native.emitter ? native.emitter : null),
}));

const {
  BleFrameAssembler,
  bluetoothCapabilities,
  buildBlePairingQr,
  encodeBleFrames,
  parseBlePairingQr,
  parsePairingMessage,
  utf8Decode,
  utf8Encode,
} = require('../../modules/loomed-direct/src/bluetoothProtocol');
const {
  bluetoothCapabilitiesMobile,
  computeBleSas,
  pairWithBleDevice,
  requestBlePermissions,
  respondToBlePairing,
  startBleDiscovery,
} = require('./bluetoothService');

function makeEmitter() {
  const listeners = {};
  return {
    addListener(event, handler) {
      (listeners[event] = listeners[event] || []).push(handler);
      return {
        remove() {
          listeners[event] = (listeners[event] || []).filter((item) => item !== handler);
        },
      };
    },
    emit(event, payload) {
      (listeners[event] || []).slice().forEach((handler) => handler(payload));
    },
  };
}

function makeBus() {
  const devices = new Map();
  return {
    register(id, native) {
      devices.set(id, native);
    },
    send(fromId, toId, data) {
      const target = devices.get(toId);
      if (!target) throw new Error('BLE_PEER_NOT_FOUND');
      setImmediate(() => target.emitter.emit('onBleMessage', { deviceId: fromId, data }));
    },
  };
}

function fakeBleNative(id, bus) {
  const emitter = makeEmitter();
  const native = {
    emitter,
    bleSupported: () => true,
    bleStartScan: jest.fn(async () => true),
    bleStopScan: jest.fn(async () => true),
    bleStartAdvertising: jest.fn(async () => true),
    bleStopAdvertising: jest.fn(async () => true),
    bleConnect: jest.fn(async () => true),
    bleDisconnect: jest.fn(async () => true),
    bleSend: jest.fn(async (toId, data) => {
      bus.send(id, toId, data);
      return true;
    }),
  };
  bus.register(id, native);
  return native;
}

describe('mobile Bluetooth protocol', () => {
  test('SAS matches the web implementation and rejects malformed messages', () => {
    const first = 'B6N8vBQgk8i3VdwbEOhstCY3StFqqFPtC9/AsrhtHHw=';
    const second = 'TSe87jE1xJRLKNJ92Amwe+EMNRYNIBMcqn6FV1SY0Hw=';
    expect(computeBleSas({ publicKeys: [second, first] })).toBe('806 029');
    expect(computeBleSas({ publicKeys: [first, second] })).toBe('806 029');
    expect(parsePairingMessage(JSON.stringify({ v: 1, type: 'confirm', sas: '12' }))).toBeNull();
    expect(parsePairingMessage(JSON.stringify({ v: 1, type: 'hello', id: 'dev-1', pub: 'short' }))).toBeNull();
  });

  test('UTF-8 framing roundtrips Cyrillic pairing payloads in <=20 byte frames', () => {
    const text = JSON.stringify({ v: 1, type: 'hello', id: 'телефон-1', n: 'Телефон', pub: 'A'.repeat(44) });
    const encoded = utf8Encode(text);
    expect(Array.from(encoded)).toEqual(Array.from(new TextEncoder().encode(text)));
    expect(utf8Decode(encoded)).toBe(text);
    const frames = encodeBleFrames(text);
    expect(frames.length).toBeGreaterThan(1);
    for (const frame of frames) expect(frame.length).toBeLessThanOrEqual(20);
    const assembler = new BleFrameAssembler();
    const reversed = frames.slice().reverse();
    let message = null;
    for (const frame of reversed) message = assembler.push(frame) || message;
    expect(message).toBe(text);
    expect(() => assembler.push(new Uint8Array([0, 1, 2]))).toThrow('BLE_FRAME_INVALID');
  });

  test('QR payload carries only identity and public key', () => {
    const qr = buildBlePairingQr({ deviceId: 'dev-1', publicKey: 'B6N8vBQgk8i3VdwbEOhstCY3StFqqFPtC9/AsrhtHHw=', name: 'Телефон' });
    const parsed = parseBlePairingQr(qr);
    expect(parsed).toEqual({ deviceId: 'dev-1', publicKey: 'B6N8vBQgk8i3VdwbEOhstCY3StFqqFPtC9/AsrhtHHw=', name: 'Телефон' });
    expect(parseBlePairingQr('https://evil.example/?id=x&k=y')).toBeNull();
  });

  test('capability flags do not claim BLE when the native module is missing', () => {
    mockState.native = null;
    mockPlatform.OS = 'ios';
    expect(bluetoothCapabilitiesMobile()).toMatchObject({ bleDiscovery: false, blePeripheral: false, fallback: 'qr-direct-multipeer' });
    mockPlatform.OS = 'android';
    expect(bluetoothCapabilitiesMobile()).toMatchObject({ bleDiscovery: false, fallback: 'qr-direct-wifidirect' });
    mockState.native = { bleSupported: () => true };
    expect(bluetoothCapabilitiesMobile()).toMatchObject({ bleDiscovery: true, blePeripheral: true });
    expect(bluetoothCapabilities({ platform: 'web', hasWebBluetooth: true, isSecureContext: false }).bleDiscovery).toBe(false);
    expect(bluetoothCapabilities({ platform: 'web', hasWebBluetooth: true, isSecureContext: true }).blePeripheral).toBe(false);
  });
});

describe('mobile BLE service with mocked native transport', () => {
  const identityFor = (secretHex) => {
    const { x25519 } = require('@noble/curves/ed25519');
    const secretKey = new Uint8Array(Buffer.from(secretHex, 'hex'));
    const pub = x25519.getPublicKey(secretKey);
    return { secretKey, publicKey: Buffer.from(pub).toString('base64') };
  };

  beforeEach(() => {
    mockPlatform.OS = 'android';
    mockPlatform.Version = 34;
    mockPermissions.granted = true;
    mockState.native = null;
  });

  test('Android 12+ requests nearby-device permissions; denial is surfaced', async () => {
    expect(await requestBlePermissions()).toBe(true);
    mockPermissions.granted = false;
    expect(await requestBlePermissions()).toBe(false);
  });

  test('discovery accumulates and deduplicates peers from scan events', async () => {
    const emitter = makeEmitter();
    const native = {
      emitter,
      bleSupported: () => true,
      bleStartScan: jest.fn(async () => true),
      bleStopScan: jest.fn(async () => true),
      bleStartAdvertising: jest.fn(async () => true),
      bleStopAdvertising: jest.fn(async () => true),
    };
    mockState.native = native;
    const seen = [];
    const stop = await startBleDiscovery({ onPeers: (peers) => seen.push(peers) });
    emitter.emit('onBlePeers', { peers: [{ id: 'AA', name: 'One' }] });
    emitter.emit('onBlePeers', { peers: [{ id: 'BB', name: 'Two' }] });
    emitter.emit('onBlePeers', { peers: [{ id: 'AA', name: 'One-updated' }] });
    expect(seen[seen.length - 1]).toEqual([
      { id: 'AA', name: 'One-updated' },
      { id: 'BB', name: 'Two' },
    ]);
    await stop();
    expect(native.bleStopScan).toHaveBeenCalled();
    expect(native.bleStopAdvertising).toHaveBeenCalled();
  });

  test('initiator and responder verify the same SAS and derive the same key', async () => {
    const bus = makeBus();
    const nativeA = fakeBleNative('AA', bus);
    const nativeB = fakeBleNative('BB', bus);
    const idA = identityFor('0102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f20');
    const idB = identityFor('1112131415161718191a1b1c1d1e1f202122232425262728292a2b2c2d2e2f30');
    let initiatorSas = '';
    let responderSas = '';

    mockState.native = nativeB;
    const responderPromise = respondToBlePairing({
      identity: idB,
      onSas: (sas) => { responderSas = sas; },
      confirmSas: async (sas) => sas === responderSas,
      timeoutMs: 2000,
    });

    mockState.native = nativeA;
    const initiator = await pairWithBleDevice({
      deviceId: 'BB',
      deviceLabel: 'Телефон A',
      identity: idA,
      onSas: (sas) => { initiatorSas = sas; },
      confirmSas: async () => true,
      timeoutMs: 2000,
    });
    const responder = await responderPromise;

    expect(initiatorSas).toMatch(/^\d{3} \d{3}$/);
    expect(responderSas).toBe(initiatorSas);
    expect(initiator.sas).toBe(responder.sas);
    expect(initiator.sharedKey).toBe(responder.sharedKey);
    expect(initiator.verified).toBe(true);
    expect(responder.verified).toBe(true);
    expect(nativeA.bleDisconnect).toHaveBeenCalled();
  });

  test('rejected confirmation never resolves pairing', async () => {
    const bus = makeBus();
    const nativeA = fakeBleNative('AA', bus);
    const nativeB = fakeBleNative('BB', bus);
    const idA = identityFor('2122232425262728292a2b2c2d2e2f303132333435363738393a3b3c3d3e3f40');
    const idB = identityFor('3132333435363738393a3b3c3d3e3f404142434445464748494a4b4c4d4e4f50');

    mockState.native = nativeB;
    const responderPromise = respondToBlePairing({ identity: idB, timeoutMs: 200, confirmSas: async () => false });
    const responderExpectation = expect(responderPromise).rejects.toThrow('BLE_PAIR_REJECTED');
    mockState.native = nativeA;
    await expect(pairWithBleDevice({
      deviceId: 'BB',
      identity: idA,
      confirmSas: async () => false,
      timeoutMs: 200,
    })).rejects.toThrow('BLE_PAIR_REJECTED');
    await responderExpectation;
  });
});
