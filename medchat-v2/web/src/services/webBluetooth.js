/**
 * Real Web Bluetooth discovery + authenticated pairing (Chrome/Edge only).
 *
 * Web Bluetooth cannot scan passively: the browser shows its own device
 * chooser filtered to BLE_SERVICE_UUID. For each chosen device we connect,
 * subscribe to notifications, exchange X25519 keys + SAS confirmation and
 * return the verified peer. Content never travels over BLE.
 */
import { x25519 } from '@noble/curves/ed25519';
import { sha256 } from '@noble/hashes/sha256';
import {
  BLE_SERVICE_UUID,
  BLE_PAIR_CHAR_UUID,
  BleFrameAssembler,
  bluetoothCapabilities,
  buildPairingConfirm,
  buildPairingHello,
  encodeBleFrames,
  parsePairingMessage,
} from './bluetoothProtocol.js';

function toBase64(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}

function fromBase64(text) {
  const binary = atob(text);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
  return out;
}

export function webBluetoothCapabilities(env = globalThis) {
  const nav = env && env.navigator;
  const secure = typeof env.isSecureContext === 'boolean' ? env.isSecureContext : true;
  return bluetoothCapabilities({
    platform: 'web',
    hasWebBluetooth: Boolean(nav && nav.bluetooth && typeof nav.bluetooth.requestDevice === 'function'),
    isSecureContext: secure,
  });
}

export function generateBleIdentity() {
  const secretKey = x25519.utils.randomPrivateKey();
  return { secretKey, publicKey: toBase64(x25519.getPublicKey(secretKey)) };
}

export function computeBleSas({ nonce, publicKeys }) {
  const sorted = [...publicKeys].map(String).sort();
  const effectiveNonce = nonce === undefined || nonce === null ? sorted.join('.') : String(nonce);
  const digest = sha256(new TextEncoder().encode(['loomed-ble-sas-v1', effectiveNonce, ...sorted].join(':')));
  const value = (((digest[0] << 24) | (digest[1] << 16) | (digest[2] << 8) | digest[3]) >>> 0) % 1000000;
  const digits = String(value).padStart(6, '0');
  return `${digits.slice(0, 3)} ${digits.slice(3)}`;
}

function withTimeout(promise, ms, message = 'BLE_PAIR_TIMEOUT') {
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
    if (timer && typeof timer.unref === 'function') timer.unref();
  });
  return Promise.race([promise, timeout]).finally(() => { if (timer) clearTimeout(timer); });
}

export function deriveBleSharedKey({ secretKey, peerPublicKey, nonce }) {
  const shared = x25519.getSharedSecret(secretKey, fromBase64(peerPublicKey));
  const digest = sha256(new Uint8Array([
    ...new TextEncoder().encode(['loomed-ble-key-v1', String(nonce)].join(':')),
    ...shared,
  ]));
  return toBase64(digest);
}

/**
 * Discovers and pairs one Loomed BLE device.
 * `onSas` receives the 6-digit code; `confirmSas` must resolve true after the
 * user compares it with the code on the other device.
 */
export async function pairWithBluetoothDevice({
  deviceId,
  name = '',
  onSas,
  confirmSas = async () => true,
  env = globalThis,
  timeoutMs = 60000,
  identity = generateBleIdentity(),
} = {}) {
  const caps = webBluetoothCapabilities(env);
  if (!caps.bleDiscovery) {
    const error = new Error(caps.reason);
    error.code = 'BLE_UNSUPPORTED';
    throw error;
  }
  const bluetooth = env.navigator.bluetooth;
  const device = await bluetooth.requestDevice({
    filters: [{ services: [BLE_SERVICE_UUID] }],
    optionalServices: [BLE_SERVICE_UUID],
  });
  const server = await device.gatt.connect();
  try {
    const service = await server.getPrimaryService(BLE_SERVICE_UUID);
    const characteristic = await service.getCharacteristic(BLE_PAIR_CHAR_UUID);
    const assembler = new BleFrameAssembler();
    let resolvePeer;
    const peerHello = new Promise((resolve, reject) => {
      resolvePeer = { resolve, reject };
    });
    let resolveConfirm;
    const peerConfirm = new Promise((resolve) => { resolveConfirm = resolve; });

    const onValue = (event) => {
      try {
        const view = event.target.value;
        const value = new Uint8Array(view.buffer, view.byteOffset || 0, view.byteLength);
        const message = assembler.push(value, timeoutMs, () => resolvePeer.reject(new Error('BLE_PAIR_TIMEOUT')));
        if (!message) return;
        const parsed = parsePairingMessage(message);
        if (!parsed) return;
        if (parsed.type === 'hello') resolvePeer.resolve(parsed);
        if (parsed.type === 'confirm') resolveConfirm(parsed.sas);
      } catch (error) {
        resolvePeer.reject(error);
      }
    };
    characteristic.addEventListener('characteristicvaluechanged', onValue);
    if (typeof characteristic.startNotifications === 'function') await characteristic.startNotifications();

    const writeMessage = async (text) => {
      for (const frame of encodeBleFrames(text)) {
        if (typeof characteristic.writeValueWithResponse === 'function') {
          await characteristic.writeValueWithResponse(frame);
        } else {
          await characteristic.writeValueWithoutResponse(frame);
        }
      }
    };

    await writeMessage(buildPairingHello({ deviceId: deviceId || device.id, name, publicKey: identity.publicKey }));
    const peer = await withTimeout(peerHello, timeoutMs);
    const nonce = [identity.publicKey, peer.pub].sort().join('.');
    const sas = computeBleSas({ publicKeys: [identity.publicKey, peer.pub] });
    if (typeof onSas === 'function') await onSas(sas, peer);
    const ok = await confirmSas(sas);
    if (!ok) throw new Error('BLE_PAIR_REJECTED');
    await writeMessage(buildPairingConfirm({ sas }));
    const peerSas = await withTimeout(peerConfirm, timeoutMs);
    if (peerSas !== sas) throw new Error('BLE_PAIR_SAS_MISMATCH');
    return {
      deviceId: device.id,
      name: device.name || peer.name || '',
      peer,
      sas,
      sharedKey: deriveBleSharedKey({ secretKey: identity.secretKey, peerPublicKey: peer.pub, nonce }),
      verified: true,
    };
  } finally {
    try {
      if (device.gatt && device.gatt.connected) device.gatt.disconnect();
    } catch {
      /* already disconnected */
    }
  }
}

/** Opens the browser's Web Bluetooth chooser and pairs the selected Loomed device. */
export async function discoverAndPairLoomedDevice(options = {}) {
  return pairWithBluetoothDevice(options);
}
