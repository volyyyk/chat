/**
 * Native BLE discovery + authenticated pairing for iOS/Android.
 *
 * The native LoomedDirect module carries only small pairing frames over a
 * write/notify characteristic. Content, files and messages are never sent
 * over BLE: they use the direct MultipeerConnectivity/Wi-Fi Direct link or
 * the encrypted relay. When native BLE is absent, capability flags say so
 * and the UI falls back to QR + direct transfer.
 */
import { Platform, PermissionsAndroid } from 'react-native';
import { x25519 } from '@noble/curves/ed25519';
import { sha256 } from '@noble/hashes/sha256';
import {
  BleFrameAssembler,
  BLE_PAIR_TIMEOUT_MS,
  bluetoothCapabilities,
  buildPairingConfirm,
  buildPairingHello,
  encodeBleFrames,
  parsePairingMessage,
} from '../../modules/loomed-direct/src/bluetoothProtocol';
import { directEventEmitter, getDirectNative } from '../../modules/loomed-direct/src/index';

function bytesToBase64(bytes) {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i];
    const b1 = i + 1 < bytes.length ? bytes[i + 1] : 0;
    const b2 = i + 2 < bytes.length ? bytes[i + 2] : 0;
    out += chars[b0 >> 2];
    out += chars[((b0 & 3) << 4) | (b1 >> 4)];
    out += i + 1 < bytes.length ? chars[((b1 & 15) << 2) | (b2 >> 6)] : '=';
    out += i + 2 < bytes.length ? chars[b2 & 63] : '=';
  }
  return out;
}

function base64ToBytes(text) {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  const clean = String(text).replace(/=+$/, '');
  const out = [];
  let buffer = 0;
  let bits = 0;
  for (let i = 0; i < clean.length; i += 1) {
    const value = chars.indexOf(clean[i]);
    if (value < 0) continue;
    buffer = (buffer << 6) | value;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out.push((buffer >> bits) & 0xff);
    }
  }
  return new Uint8Array(out);
}

function utf8Encode(text) {
  const out = [];
  for (let i = 0; i < text.length; i += 1) {
    let code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        code = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
        i += 1;
      }
    }
    if (code < 0x80) out.push(code);
    else if (code < 0x800) out.push(0xc0 | (code >> 6), 0x80 | (code & 63));
    else if (code < 0x10000) out.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 63), 0x80 | (code & 63));
    else out.push(0xf0 | (code >> 18), 0x80 | ((code >> 12) & 63), 0x80 | ((code >> 6) & 63), 0x80 | (code & 63));
  }
  return new Uint8Array(out);
}

function utf8Decode(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i += 1) {
    const b = bytes[i];
    if (b < 0x80) out += String.fromCharCode(b);
    else if (b < 0xe0) {
      out += String.fromCharCode(((b & 31) << 6) | (bytes[i + 1] & 63));
      i += 1;
    } else if (b < 0xf0) {
      out += String.fromCharCode(((b & 15) << 12) | ((bytes[i + 1] & 63) << 6) | (bytes[i + 2] & 63));
      i += 2;
    } else {
      const code = ((b & 7) << 18) | ((bytes[i + 1] & 63) << 12) | ((bytes[i + 2] & 63) << 6) | (bytes[i + 3] & 63);
      out += String.fromCodePoint(code);
      i += 3;
    }
  }
  return out;
}

export function generateBleIdentity() {
  const secretKey = x25519.utils.randomPrivateKey();
  return { secretKey, publicKey: bytesToBase64(x25519.getPublicKey(secretKey)) };
}

function safeBleDeviceId(value) {
  const clean = String(value || '').replace(/[^A-Za-z0-9._:-]/g, '-').slice(0, 50);
  return clean || 'loomed-device';
}

export function computeBleSas({ nonce, publicKeys }) {
  const sorted = [...publicKeys].map(String).sort();
  const effectiveNonce = nonce === undefined || nonce === null ? sorted.join('.') : String(nonce);
  const digest = sha256(utf8Encode(['loomed-ble-sas-v1', effectiveNonce, ...sorted].join(':')));
  const value = (((digest[0] << 24) | (digest[1] << 16) | (digest[2] << 8) | digest[3]) >>> 0) % 1000000;
  const digits = String(value).padStart(6, '0');
  return `${digits.slice(0, 3)} ${digits.slice(3)}`;
}

export function deriveBleSharedKey({ secretKey, peerPublicKey, nonce }) {
  const shared = x25519.getSharedSecret(secretKey, base64ToBytes(peerPublicKey));
  const digest = sha256(new Uint8Array([
    ...utf8Encode(['loomed-ble-key-v1', String(nonce)].join(':')),
    ...shared,
  ]));
  return bytesToBase64(digest);
}

export function bluetoothCapabilitiesMobile() {
  const native = getDirectNative();
  const hasNativeBle = Boolean(native && typeof native.bleSupported === 'function' && native.bleSupported());
  return bluetoothCapabilities({ platform: Platform.OS, hasNativeBle });
}

export async function requestBlePermissions() {
  if (Platform.OS === 'ios') return true;
  if (Platform.OS !== 'android') return false;
  const api = Number(Platform.Version) || 0;
  const permissions = api >= 31
    ? [
      PermissionsAndroid.PERMISSIONS.BLUETOOTH_SCAN,
      PermissionsAndroid.PERMISSIONS.BLUETOOTH_CONNECT,
      PermissionsAndroid.PERMISSIONS.BLUETOOTH_ADVERTISE,
    ].filter(Boolean)
    : [PermissionsAndroid.PERMISSIONS.ACCESS_FINE_LOCATION].filter(Boolean);
  if (!permissions.length) return false;
  const result = await PermissionsAndroid.requestMultiple(permissions);
  return permissions.every((permission) => result[permission] === PermissionsAndroid.RESULTS.GRANTED);
}

function nativeBleOrThrow() {
  const native = getDirectNative();
  if (!native || typeof native.bleSupported !== 'function' || !native.bleSupported()) {
    const caps = bluetoothCapabilitiesMobile();
    const error = new Error(caps.reason);
    error.code = 'BLE_UNSUPPORTED';
    error.fallback = caps.fallback;
    throw error;
  }
  return native;
}

export async function startBleDiscovery({ onPeers, onError } = {}) {
  const native = nativeBleOrThrow();
  const granted = await requestBlePermissions();
  if (!granted) {
    const error = new Error('Нужно разрешение на поиск устройств поблизости');
    error.code = 'BLE_PERMISSION_DENIED';
    throw error;
  }
  const emitter = directEventEmitter(native);
  const subs = [];
  const discovered = new Map();
  if (emitter) {
    subs.push(emitter.addListener('onBlePeers', (payload) => {
      for (const peer of (payload && payload.peers) || []) {
        if (peer && peer.id) discovered.set(peer.id, { ...discovered.get(peer.id), ...peer });
      }
      if (onPeers) onPeers(Array.from(discovered.values()));
    }));
    subs.push(emitter.addListener('onBleError', (payload) => {
      if (onError) onError(payload || { code: 'BLE_ERROR' });
    }));
  }
  await native.bleStartAdvertising();
  await native.bleStartScan();
  return async () => {
    for (const sub of subs) {
      try {
        sub.remove();
      } catch {
        /* ignore */
      }
    }
    try { await native.bleStopScan(); } catch { /* ignore */ }
    try { await native.bleStopAdvertising(); } catch { /* ignore */ }
  };
}

/**
 * Connects to a discovered device and performs the authenticated pairing:
 * exchange ephemeral X25519 public keys, show the same 6-digit SAS on both
 * screens, confirm explicitly, verify the peer confirmation. Resolves only
 * after both sides confirmed the same SAS.
 */
export async function pairWithBleDevice({
  deviceId,
  deviceLabel = '',
  onSas,
  confirmSas = async () => true,
  timeoutMs = BLE_PAIR_TIMEOUT_MS,
  identity = generateBleIdentity(),
} = {}) {
  const native = nativeBleOrThrow();
  if (!deviceId) throw new Error('BLE_DEVICE_REQUIRED');
  const emitter = directEventEmitter(native);
  const assembler = new BleFrameAssembler();
  const helloWaiters = [];
  const confirmWaiters = [];
  const subs = [];
  if (emitter) {
    subs.push(emitter.addListener('onBleMessage', (payload) => {
      if (!payload || payload.deviceId !== deviceId) return;
      try {
        const message = assembler.push(base64ToBytes(payload.data), timeoutMs);
        if (!message) return;
        const parsed = parsePairingMessage(message);
        if (!parsed) return;
        if (parsed.type === 'hello') helloWaiters.splice(0).forEach((resolve) => resolve(parsed));
        if (parsed.type === 'confirm') confirmWaiters.splice(0).forEach((resolve) => resolve(parsed.sas));
      } catch {
        /* malformed frame is ignored; pairing times out */
      }
    }));
  }
  const timers = new Set();
  const waitFor = (waiters) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      timers.delete(timer);
      const index = waiters.indexOf(done);
      if (index >= 0) waiters.splice(index, 1);
      reject(new Error('BLE_PAIR_TIMEOUT'));
    }, timeoutMs);
    if (timer && typeof timer.unref === 'function') timer.unref();
    timers.add(timer);
    const done = (value) => {
      clearTimeout(timer);
      timers.delete(timer);
      resolve(value);
    };
    waiters.push(done);
  });
  const send = async (text) => {
    for (const frame of encodeBleFrames(text)) {
      await native.bleSend(deviceId, bytesToBase64(frame));
    }
  };
  try {
    const helloPromise = waitFor(helloWaiters);
    const confirmPromise = waitFor(confirmWaiters);
    await native.bleConnect(deviceId);
    await send(buildPairingHello({ deviceId: safeBleDeviceId(deviceLabel || deviceId), name: deviceLabel, publicKey: identity.publicKey }));
    const peer = await helloPromise;
    const nonce = [identity.publicKey, peer.pub].sort().join('.');
    const sas = computeBleSas({ nonce, publicKeys: [identity.publicKey, peer.pub] });
    if (typeof onSas === 'function') await onSas(sas, peer);
    const confirmed = await confirmSas(sas);
    if (!confirmed) throw new Error('BLE_PAIR_REJECTED');
    await send(buildPairingConfirm({ sas }));
    const peerSas = await confirmPromise;
    if (peerSas !== sas) throw new Error('BLE_PAIR_SAS_MISMATCH');
    return {
      deviceId,
      name: peer.name || deviceLabel,
      peer,
      sas,
      sharedKey: deriveBleSharedKey({ secretKey: identity.secretKey, peerPublicKey: peer.pub, nonce }),
      verified: true,
    };
  } finally {
    for (const timer of timers) clearTimeout(timer);
    timers.clear();
    for (const sub of subs) {
      try {
        sub.remove();
      } catch {
        /* ignore */
      }
    }
    try { await native.bleDisconnect(); } catch { /* ignore */ }
  }
}

/**
 * Peripheral/central side of the same pairing protocol: answers an incoming
 * BLE hello on the advertising GATT server, shows the same SAS, waits for the
 * explicit confirmation and resolves only after the peer confirmed it.
 */
export async function respondToBlePairing({
  onSas,
  confirmSas = async () => true,
  timeoutMs = BLE_PAIR_TIMEOUT_MS,
  identity = generateBleIdentity(),
} = {}) {
  const native = nativeBleOrThrow();
  const emitter = directEventEmitter(native);
  const assemblers = new Map();
  const sessions = new Map();
  const started = new Set();
  const subs = [];
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (error, result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      for (const sub of subs) {
        try { sub.remove(); } catch { /* ignore */ }
      }
      if (error) reject(error);
      else resolve(result);
    };
    const timer = setTimeout(() => finish(new Error('BLE_PAIR_TIMEOUT')), timeoutMs);
    if (timer && typeof timer.unref === 'function') timer.unref();
    const send = async (remoteId, text) => {
      for (const frame of encodeBleFrames(text)) {
        await native.bleSend(remoteId, bytesToBase64(frame));
      }
    };
    const handle = async (payload) => {
      if (!payload || !payload.deviceId) return;
      const remoteId = payload.deviceId;
      let assembler = assemblers.get(remoteId);
      if (!assembler) {
        assembler = new BleFrameAssembler();
        assemblers.set(remoteId, assembler);
      }
      let message;
      try {
        message = assembler.push(base64ToBytes(payload.data), timeoutMs);
      } catch {
        assembler.reset();
        return;
      }
      if (!message) return;
      const parsed = parsePairingMessage(message);
      if (!parsed) return;
      if (parsed.type === 'hello' && !started.has(remoteId)) {
        started.add(remoteId);
        try {
          await send(remoteId, buildPairingHello({
            deviceId: safeBleDeviceId(identity.publicKey),
            name: '',
            publicKey: identity.publicKey,
          }));
          const nonce = [identity.publicKey, parsed.pub].sort().join('.');
          const sas = computeBleSas({ nonce, publicKeys: [identity.publicKey, parsed.pub] });
          const session = { sas, peer: parsed, nonce, confirmed: false, earlyPeerSas: null };
          sessions.set(remoteId, session);
          const complete = () => finish(null, {
            deviceId: remoteId,
            name: session.peer.name || remoteId,
            peer: session.peer,
            sas: session.sas,
            sharedKey: deriveBleSharedKey({
              secretKey: identity.secretKey,
              peerPublicKey: session.peer.pub,
              nonce: session.nonce,
            }),
            verified: true,
          });
          if (typeof onSas === 'function') await onSas(sas, parsed);
          const confirmed = await confirmSas(sas);
          if (!confirmed) {
            finish(new Error('BLE_PAIR_REJECTED'));
            return;
          }
          session.confirmed = true;
          await send(remoteId, buildPairingConfirm({ sas }));
          if (session.earlyPeerSas !== null) {
            if (session.earlyPeerSas !== sas) finish(new Error('BLE_PAIR_SAS_MISMATCH'));
            else complete();
          }
        } catch (error) {
          finish(error);
        }
        return;
      }
      if (parsed.type === 'confirm') {
        const session = sessions.get(remoteId);
        if (!session) return;
        if (!session.confirmed) {
          session.earlyPeerSas = parsed.sas;
          return;
        }
        if (parsed.sas !== session.sas) {
          finish(new Error('BLE_PAIR_SAS_MISMATCH'));
          return;
        }
        finish(null, {
          deviceId: remoteId,
          name: session.peer.name || remoteId,
          peer: session.peer,
          sas: session.sas,
          sharedKey: deriveBleSharedKey({
            secretKey: identity.secretKey,
            peerPublicKey: session.peer.pub,
            nonce: session.nonce,
          }),
          verified: true,
        });
      }
    };
    if (!emitter) {
      finish(new Error('BLE_UNSUPPORTED'));
      return;
    }
    subs.push(emitter.addListener('onBleMessage', (payload) => {
      handle(payload).catch((error) => finish(error));
    }));
  });
}

export const bleCryptoInternals = { utf8Encode, utf8Decode, bytesToBase64, base64ToBytes };
