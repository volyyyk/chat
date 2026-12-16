/**
 * Чистый протокол прямой передачи Loomed между устройствами (без нативного
 * кода и без сети), чтобы его можно было проверять Node-тестами.
 *
 * QR прямого переноса: `medchat-direct://v1?k=<key>&h=<sha512>&s=<bytes>`.
 * Ключ шифрования снимка (`k`) едет только в QR, который сканирует новое
 * устройство; по сети и через нативный транспорт идёт лишь шифротекст.
 * `h` — SHA-512 шифротекста, `s` — его размер в байтах (для возобновления и
 * проверки размера до расшифровки).
 */

export const DIRECT_QR_PREFIX = 'medchat-direct://v1';
export const DIRECT_PORT = 8988;
export const DIRECT_HEADER_BYTES = 8;
export const DIRECT_CHUNK_BYTES = 64 * 1024;
export const DIRECT_IOS_SERVICE_TYPE = 'loomed-xfer';

export const DIRECT_TRANSPORTS = {
  ANDROID: 'wifi-direct',
  IOS: 'multipeer',
  RELAY: 'relay',
};

const MAX_UINT64 = Number.MAX_SAFE_INTEGER;
const UINT32 = 0x100000000;

export function encodeUint64BE(value) {
  if (!Number.isInteger(value) || value < 0 || value > MAX_UINT64) {
    throw new Error('DIRECT_UINT64_INVALID');
  }
  const out = new Uint8Array(8);
  const hi = Math.floor(value / UINT32);
  const lo = value - hi * UINT32;
  out[0] = (hi >>> 24) & 0xff;
  out[1] = (hi >>> 16) & 0xff;
  out[2] = (hi >>> 8) & 0xff;
  out[3] = hi & 0xff;
  out[4] = (lo >>> 24) & 0xff;
  out[5] = (lo >>> 16) & 0xff;
  out[6] = (lo >>> 8) & 0xff;
  out[7] = lo & 0xff;
  return out;
}

export function decodeUint64BE(bytes) {
  if (!bytes || bytes.length < 8) {
    throw new Error('DIRECT_UINT64_SHORT');
  }
  const hi = (((bytes[0] << 24) | (bytes[1] << 16) | (bytes[2] << 8) | bytes[3]) >>> 0);
  const lo = (((bytes[4] << 24) | (bytes[5] << 16) | (bytes[6] << 8) | bytes[7]) >>> 0);
  const value = hi * UINT32 + lo;
  if (value > MAX_UINT64) {
    throw new Error('DIRECT_UINT64_RANGE');
  }
  return value;
}

/**
 * Сколько байт уже есть на принимающей стороне и можно ли продолжить с этого
 * места. Повреждённый или более длинный файл начинается заново с нуля.
 */
export function resumeOffsetFor(existingBytes, expectedBytes) {
  if (!Number.isInteger(expectedBytes) || expectedBytes < 0 || expectedBytes > MAX_UINT64) {
    throw new Error('DIRECT_SIZE_INVALID');
  }
  if (!Number.isInteger(existingBytes) || existingBytes < 0) return 0;
  if (existingBytes > expectedBytes) return 0;
  return existingBytes;
}

export function buildDirectQr({ keyB64, sha512, size }) {
  if (typeof keyB64 !== 'string' || keyB64.length < 16) {
    throw new Error('DIRECT_KEY_INVALID');
  }
  if (typeof sha512 !== 'string' || !/^[a-f0-9]{128}$/.test(sha512)) {
    throw new Error('DIRECT_HASH_INVALID');
  }
  if (!Number.isInteger(size) || size <= 0 || size > MAX_UINT64) {
    throw new Error('DIRECT_SIZE_INVALID');
  }
  const query = [
    'k=' + encodeURIComponent(keyB64),
    'h=' + sha512,
    's=' + String(size),
  ].join('&');
  return DIRECT_QR_PREFIX + '?' + query;
}

export function parseDirectQr(data) {
  if (typeof data !== 'string') return null;
  const prefix = DIRECT_QR_PREFIX + '?';
  if (data.indexOf(prefix) !== 0) return null;
  const query = data.slice(prefix.length);
  const params = {};
  for (const part of query.split('&')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    const key = part.slice(0, idx);
    let value;
    try {
      value = decodeURIComponent(part.slice(idx + 1));
    } catch {
      return null;
    }
    params[key] = value;
  }
  const keyB64 = params.k;
  const sha512 = params.h;
  const size = Number(params.s);
  if (typeof keyB64 !== 'string' || keyB64.length < 16) return null;
  if (typeof sha512 !== 'string' || !/^[a-f0-9]{128}$/.test(sha512)) return null;
  if (!Number.isSafeInteger(size) || size <= 0) return null;
  return { keyB64, sha512, size };
}

/**
 * Порядок транспортов для переноса: сначала прямая связь между устройствами
 * (Android Wi-Fi Direct, iOS MultipeerConnectivity), затем зашифрованный
 * relay через сервер. Relay доступен всегда, пока есть сеть.
 */
export function directTransportPlan({ platform, wifiDirectSupported, multipeerSupported, relayAvailable = true }) {
  const plan = [];
  if (platform === 'android' && wifiDirectSupported) {
    plan.push(DIRECT_TRANSPORTS.ANDROID);
  }
  if (platform === 'ios' && multipeerSupported) {
    plan.push(DIRECT_TRANSPORTS.IOS);
  }
  if (relayAvailable) plan.push(DIRECT_TRANSPORTS.RELAY);
  return plan;
}

/**
 * Разбивка файла на куски для прогресса и возобновления.
 */
export function chunkRanges(totalBytes, chunkBytes = DIRECT_CHUNK_BYTES) {
  if (!Number.isInteger(totalBytes) || totalBytes < 0) {
    throw new Error('DIRECT_SIZE_INVALID');
  }
  if (!Number.isInteger(chunkBytes) || chunkBytes <= 0) {
    throw new Error('DIRECT_CHUNK_INVALID');
  }
  const ranges = [];
  for (let offset = 0; offset < totalBytes; offset += chunkBytes) {
    ranges.push({ offset, length: Math.min(chunkBytes, totalBytes - offset) });
  }
  return ranges;
}

/**
 * Адрес группы Wi-Fi Direct на Android: группа всегда доступна по
 * 192.168.49.1, владелец группы (group owner) слушает порт передачи.
 */
export const DIRECT_GO_HOST = '192.168.49.1';

/**
 * Что делает сторона после того, как Wi-Fi Direct группа сформирована:
 * владелец группы слушает, клиент подключается к адресу владельца группы.
 * На iOS сессия MultipeerConnectivity симметрична — роль не нужна.
 */
export function directLinkRole({ platform, isGroupOwner, port = DIRECT_PORT }) {
  if (platform === 'ios') {
    return { action: 'session', port };
  }
  if (isGroupOwner) {
    return { action: 'listen', port };
  }
  return { action: 'connect', host: DIRECT_GO_HOST, port };
}

export function normalizeDirectPeers(payload) {
  const list = payload && Array.isArray(payload.peers) ? payload.peers : [];
  return list
    .filter((peer) => peer && typeof peer.id === 'string' && peer.id.length > 0)
    .map((peer) => ({
      id: peer.id,
      name: typeof peer.name === 'string' && peer.name.length > 0 ? peer.name : peer.id,
    }));
}
