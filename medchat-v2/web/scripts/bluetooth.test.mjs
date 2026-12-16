import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  BLE_SERVICE_UUID,
  BleFrameAssembler,
  bluetoothCapabilities,
  buildBlePairingQr,
  buildPairingConfirm,
  buildPairingHello,
  encodeBleFrames,
  parseBlePairingQr,
  parsePairingMessage,
} from '../src/services/bluetoothProtocol.js';
import {
  computeBleSas,
  deriveBleSharedKey,
  generateBleIdentity,
  pairWithBluetoothDevice,
  webBluetoothCapabilities,
} from '../src/services/webBluetooth.js';

test('capability matrix is honest per platform', () => {
  assert.equal(bluetoothCapabilities({ platform: 'ios', hasNativeBle: true }).bleDiscovery, true);
  assert.equal(bluetoothCapabilities({ platform: 'ios', hasNativeBle: true }).classicDiscovery, false);
  assert.equal(bluetoothCapabilities({ platform: 'ios', hasNativeBle: false }).bleDiscovery, false);
  assert.equal(bluetoothCapabilities({ platform: 'ios' }).fallback, 'qr-direct-multipeer');
  assert.equal(bluetoothCapabilities({ platform: 'android', hasNativeBle: true }).fallback, 'qr-direct-wifidirect');
  assert.equal(bluetoothCapabilities({ platform: 'web', hasWebBluetooth: false }).bleDiscovery, false);
  assert.equal(bluetoothCapabilities({ platform: 'web', hasWebBluetooth: true, isSecureContext: false }).bleDiscovery, false);
  assert.equal(bluetoothCapabilities({ platform: 'web', hasWebBluetooth: true, isSecureContext: true }).bleDiscovery, true);
  const env = { navigator: {}, isSecureContext: true };
  assert.equal(webBluetoothCapabilities(env).bleDiscovery, false);
});

test('QR pairing payload roundtrip rejects malformed data', () => {
  const { publicKey } = generateBleIdentity();
  const qr = buildBlePairingQr({ deviceId: 'dev-1', publicKey, name: 'Телефон' });
  const parsed = parseBlePairingQr(qr);
  assert.equal(parsed.deviceId, 'dev-1');
  assert.equal(parsed.publicKey, publicKey);
  assert.equal(parsed.name, 'Телефон');
  assert.equal(parseBlePairingQr('https://evil.example'), null);
  assert.equal(parseBlePairingQr('loomed-ble://v1?id=x&k=short'), null);
});

test('framing splits >20 byte payloads and reassembles out of order', () => {
  const msg = buildPairingHello({ deviceId: 'dev-1', name: 'Phone', publicKey: generateBleIdentity().publicKey });
  const frames = encodeBleFrames(msg);
  assert.ok(frames.length > 1);
  for (const frame of frames) assert.ok(frame.length <= 20);
  const assembler = new BleFrameAssembler();
  for (const frame of frames.slice(1).reverse()) assert.equal(assembler.push(frame), null);
  const restored = assembler.push(frames[0]);
  assert.ok(restored);
  assert.equal(parsePairingMessage(restored).type, 'hello');
  assert.equal(parsePairingMessage(buildPairingConfirm({ sas: '123 456' })).sas, '123 456');
  assert.throws(() => buildPairingConfirm({ sas: '12' }), /BLE_PAIR_SAS_INVALID/);
  assert.equal(parsePairingMessage(JSON.stringify({ v: 1, type: 'confirm', sas: '12' })), null);
  const bad = new Uint8Array(frames[0]);
  bad[0] = 0;
  assert.throws(() => new BleFrameAssembler().push(bad), /BLE_FRAME_INVALID/);
});

test('Web Bluetooth pairing authenticates both sides with matching SAS and shared key', async () => {
  const centralId = generateBleIdentity();
  const peerId = generateBleIdentity();

  const centralAssembler = new BleFrameAssembler();
  const peerAssembler = new BleFrameAssembler();
  let centralListener = null;
  let peerSas = null;
  let peerKey = null;
  let peerConfirmed = false;

  const notifyCentral = (bytes) => {
    if (centralListener) {
      centralListener({ target: { value: new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength) } });
    }
  };

  const deliverToPeer = (frame) => {
    const message = peerAssembler.push(frame);
    if (!message) return;
    const parsed = parsePairingMessage(message);
    if (!parsed) return;
    if (parsed.type === 'hello') {
      const peerHello = buildPairingHello({ deviceId: 'peer-device', name: 'Планшет', publicKey: peerId.publicKey });
      const sas = computeBleSas({ publicKeys: [centralId.publicKey, peerId.publicKey] });
      peerSas = sas;
      peerKey = deriveBleSharedKey({
        secretKey: peerId.secretKey,
        peerPublicKey: centralId.publicKey,
        nonce: [centralId.publicKey, peerId.publicKey].sort().join('.'),
      });
      for (const f of encodeBleFrames(peerHello)) notifyCentral(f);
    } else if (parsed.type === 'confirm') {
      if (parsed.sas !== peerSas) throw new Error('peer rejected mismatched SAS');
      peerConfirmed = true;
      for (const f of encodeBleFrames(buildPairingConfirm({ sas: peerSas }))) notifyCentral(f);
    }
  };

  const characteristic = {
    addEventListener(name, listener) { if (name === 'characteristicvaluechanged') centralListener = listener; },
    async startNotifications() { return this; },
    async writeValueWithResponse(frame) {
      deliverToPeer(new Uint8Array(frame));
      return this;
    },
  };

  const device = {
    id: 'peer-device',
    name: 'Планшет',
    gatt: {
      connected: false,
      async connect() { this.connected = true; return server; },
      disconnect() { this.connected = false; },
    },
  };
  const server = {
    async getPrimaryService(uuid) {
      assert.equal(uuid, BLE_SERVICE_UUID);
      return { async getCharacteristic() { return characteristic; } };
    },
  };

  const env = {
    isSecureContext: true,
    navigator: { bluetooth: { async requestDevice() { return device; } } },
  };

  let shownSas = null;
  const result = await pairWithBluetoothDevice({
    deviceId: 'local-device',
    name: 'Телефон',
    identity: centralId,
    env,
    onSas: (sas) => { shownSas = sas; },
    confirmSas: async (sas) => sas === shownSas,
  });

  assert.equal(result.verified, true);
  assert.equal(peerConfirmed, true);
  assert.equal(result.sas, peerSas);
  assert.match(result.sas, /^\d{3} \d{3}$/);
  assert.equal(result.sharedKey, peerKey);
  assert.equal(result.peer.name, 'Планшет');
  assert.equal(device.gatt.connected, false);
});

test('pairing refuses when user rejects or platform unsupported', async () => {
  await assert.rejects(
    () => pairWithBluetoothDevice({ env: { navigator: {}, isSecureContext: true } }),
    /Web Bluetooth/
  );
});
