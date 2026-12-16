/**
 * LOOMED Bluetooth LE discovery/pairing protocol.
 *
 * BLE carries only discovery and the authenticated pairing handshake (public
 * keys + 6-digit SAS confirmation); it never carries messages, files or
 * medical data. Payloads are chunked into <=20-byte ATT packets so pairing
 * works without a negotiated large MTU.
 */
export const BLE_SERVICE_UUID = '6c6f6f6d-2d62-6c65-0001-000000000001';
export const BLE_PAIR_CHAR_UUID = '6c6f6f6d-2d62-6c65-0002-000000000002';
export const BLE_PREFIX = 'loomed-ble://v1';
export const BLE_FRAME_HEADER = 3;
export const BLE_FRAME_DATA_MAX = 16;
export const BLE_MAX_MESSAGE_BYTES = 1024;
export const BLE_PAIR_TIMEOUT_MS = 60000;

/** Pure-JS UTF-8 helpers: Hermes does not provide TextEncoder/TextDecoder. */
export function utf8Encode(text) {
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

export function utf8Decode(bytes) {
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

/**
 * What each platform can really do. No UI may present a path as working when
 * its capability flag is false.
 */
export function bluetoothCapabilities({ platform, hasNativeBle = false, hasWebBluetooth = false, isSecureContext = true } = {}) {
  const p = String(platform || '').toLowerCase();
  if (p === 'ios') {
    return {
      platform: 'ios',
      classicDiscovery: false,
      bleDiscovery: Boolean(hasNativeBle),
      blePeripheral: Boolean(hasNativeBle),
      requiresScanPermission: Boolean(hasNativeBle),
      reason: hasNativeBle
        ? 'iOS: только BLE (CoreBluetooth); классический Bluetooth-поиск недоступен.'
        : 'iOS: BLE-модуль не собран в этой сборке; используйте QR + MultipeerConnectivity.',
      fallback: 'qr-direct-multipeer',
      fallbackLabel: 'QR-код и прямой канал MultipeerConnectivity',
    };
  }
  if (p === 'android') {
    return {
      platform: 'android',
      classicDiscovery: false,
      bleDiscovery: Boolean(hasNativeBle),
      blePeripheral: Boolean(hasNativeBle),
      requiresScanPermission: Boolean(hasNativeBle),
      reason: hasNativeBle
        ? 'Android: BLE-поиск требует разрешений «Устройства поблизости» (Android 12+) или геолокации (Android 11 и ниже).'
        : 'Android: BLE-модуль не собран в этой сборке; используйте QR + Wi-Fi Direct.',
      fallback: 'qr-direct-wifidirect',
      fallbackLabel: 'QR-код и прямой канал Wi-Fi Direct',
    };
  }
  if (p === 'web') {
    const supported = Boolean(hasWebBluetooth && isSecureContext);
    return {
      platform: 'web',
      classicDiscovery: false,
      bleDiscovery: supported,
      blePeripheral: false,
      requiresScanPermission: supported,
      reason: supported
        ? 'Браузер поддерживает Web Bluetooth (Chrome/Edge, в том числе Android); выбор устройства открывает системный диалог.'
        : 'Web Bluetooth недоступен (Safari/iOS или небезопасный контекст); используйте QR-код и прямой канал.',
      fallback: 'qr-direct-relay',
      fallbackLabel: 'QR-код, прямой канал или защищённый relay',
    };
  }
  return {
    platform: p || 'unknown',
    classicDiscovery: false,
    bleDiscovery: false,
    blePeripheral: false,
    requiresScanPermission: false,
    reason: 'Платформа не определена.',
    fallback: 'qr-direct-relay',
    fallbackLabel: 'QR-код или защищённый relay',
  };
}

export function buildBlePairingQr({ deviceId, publicKey, name = '' }) {
  if (!deviceId || !publicKey) throw new Error('BLE_PAIR_QR_INVALID');
  const params = new URLSearchParams({ id: String(deviceId), k: String(publicKey) });
  if (name) params.set('n', String(name).slice(0, 40));
  return `${BLE_PREFIX}?${params.toString()}`;
}

export function parseBlePairingQr(text) {
  if (typeof text !== 'string' || !text.startsWith(`${BLE_PREFIX}?`)) return null;
  try {
    const params = new URLSearchParams(text.slice(text.indexOf('?') + 1));
    const deviceId = params.get('id');
    const publicKey = params.get('k');
    if (!deviceId || !publicKey) return null;
    if (!/^[A-Za-z0-9._:-]{1,64}$/.test(deviceId)) return null;
    if (!/^[A-Za-z0-9+/_-]{40,64}={0,2}$/.test(publicKey)) return null;
    const name = params.get('n') || '';
    return { deviceId, publicKey, name: name.slice(0, 40) };
  } catch {
    return null;
  }
}

/** Splits a UTF-8 message into BLE ATT-sized packets: [seq, total, ...bytes]. */
export function encodeBleFrames(message) {
  const bytes = typeof message === 'string'
    ? utf8Encode(message)
    : new Uint8Array(message);
  if (!bytes.length || bytes.length > BLE_MAX_MESSAGE_BYTES) throw new Error('BLE_MESSAGE_SIZE');
  const chunks = Math.ceil(bytes.length / BLE_FRAME_DATA_MAX);
  if (chunks > 255) throw new Error('BLE_MESSAGE_SIZE');
  const frames = [];
  for (let seq = 0; seq < chunks; seq += 1) {
    const slice = bytes.slice(seq * BLE_FRAME_DATA_MAX, (seq + 1) * BLE_FRAME_DATA_MAX);
    const frame = new Uint8Array(BLE_FRAME_HEADER + slice.length);
    frame[0] = 0xb1;
    frame[1] = seq;
    frame[2] = chunks;
    frame.set(slice, BLE_FRAME_HEADER);
    frames.push(frame);
  }
  return frames;
}

export class BleFrameAssembler {
  constructor(maxBytes = BLE_MAX_MESSAGE_BYTES) {
    this.maxBytes = maxBytes;
    this.parts = new Map();
    this.total = null;
    this.timer = null;
  }

  reset() {
    this.parts.clear();
    this.total = null;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  push(frame, timeoutMs = BLE_PAIR_TIMEOUT_MS, onTimeout) {
    const bytes = frame instanceof Uint8Array ? frame : new Uint8Array(frame);
    if (bytes.length <= BLE_FRAME_HEADER || bytes[0] !== 0xb1) throw new Error('BLE_FRAME_INVALID');
    const seq = bytes[1];
    const total = bytes[2];
    if (total < 1) throw new Error('BLE_FRAME_INVALID');
    if (this.total !== null && this.total !== total) throw new Error('BLE_FRAME_MISMATCH');
    this.total = total;
    if (!this.timer) {
      this.timer = setTimeout(() => {
        this.reset();
        if (typeof onTimeout === 'function') onTimeout();
      }, timeoutMs);
      if (this.timer && typeof this.timer.unref === 'function') this.timer.unref();
    }
    this.parts.set(seq, bytes.slice(BLE_FRAME_HEADER));
    let size = 0;
    for (let i = 0; i < total; i += 1) {
      if (!this.parts.has(i)) return null;
      size += this.parts.get(i).length;
    }
    if (size > this.maxBytes) {
      this.reset();
      throw new Error('BLE_MESSAGE_SIZE');
    }
    const out = new Uint8Array(size);
    let offset = 0;
    for (let i = 0; i < total; i += 1) {
      out.set(this.parts.get(i), offset);
      offset += this.parts.get(i).length;
    }
    this.reset();
    return utf8Decode(out);
  }
}

/** Pairing message contract (only identity, public key, SAS). */
export function buildPairingHello({ deviceId, name = '', publicKey }) {
  if (!deviceId || !publicKey) throw new Error('BLE_PAIR_HELLO_INVALID');
  return JSON.stringify({ v: 1, type: 'hello', id: String(deviceId).slice(0, 64), n: String(name).slice(0, 40), pub: publicKey });
}

export function buildPairingConfirm({ sas }) {
  if (!/^\d{3} \d{3}$/.test(String(sas))) throw new Error('BLE_PAIR_SAS_INVALID');
  return JSON.stringify({ v: 1, type: 'confirm', sas });
}

export function parsePairingMessage(raw) {
  try {
    const msg = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (!msg || msg.v !== 1) return null;
    if (msg.type === 'hello') {
      if (!/^[A-Za-z0-9._:-]{1,64}$/.test(String(msg.id || ''))) return null;
      if (!/^[A-Za-z0-9+/_-]{40,64}={0,2}$/.test(String(msg.pub || ''))) return null;
      return { v: 1, type: 'hello', id: msg.id, name: String(msg.n || '').slice(0, 40), pub: msg.pub };
    }
    if (msg.type === 'confirm') {
      if (!/^\d{3} \d{3}$/.test(String(msg.sas || ''))) return null;
      return { v: 1, type: 'confirm', sas: msg.sas };
    }
    return null;
  } catch {
    return null;
  }
}
