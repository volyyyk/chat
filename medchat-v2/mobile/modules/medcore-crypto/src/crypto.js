// Логика обёртки без зависимости от expo-modules-core: нативный модуль
// передаётся в createMedcoreCrypto(native), поэтому в тестах подменяется моком.

const B64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const LOOKUP = new Uint8Array(128).fill(255);
for (let i = 0; i < CHARS.length; i++) LOOKUP[CHARS.charCodeAt(i)] = i;

// Своя реализация: в Hermes (RN 0.71) нет btoa/atob и Buffer.
export function bytesToBase64(bytes) {
  if (!(bytes instanceof Uint8Array)) throw new MedcoreCryptoError('InvalidArgument', 'expected Uint8Array');
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i];
    const b = i + 1 < bytes.length ? bytes[i + 1] : 0;
    const c = i + 2 < bytes.length ? bytes[i + 2] : 0;
    out += CHARS[a >> 2] + CHARS[((a & 3) << 4) | (b >> 4)];
    out += i + 1 < bytes.length ? CHARS[((b & 15) << 2) | (c >> 6)] : '=';
    out += i + 2 < bytes.length ? CHARS[c & 63] : '=';
  }
  return out;
}

export function base64ToBytes(s) {
  if (typeof s !== 'string' || !B64_RE.test(s)) throw new MedcoreCryptoError('InvalidArgument', 'invalid base64');
  let pad = 0;
  if (s.endsWith('==')) pad = 2;
  else if (s.endsWith('=')) pad = 1;
  const out = new Uint8Array((s.length / 4) * 3 - pad);
  let o = 0;
  for (let i = 0; i < s.length; i += 4) {
    const v = [0, 1, 2, 3].map((k) => {
      const ch = s.charCodeAt(i + k);
      return ch === 61 ? 0 : LOOKUP[ch];
    });
    const n = (v[0] << 18) | (v[1] << 12) | (v[2] << 6) | v[3];
    if (o < out.length) out[o++] = (n >> 16) & 255;
    if (o < out.length) out[o++] = (n >> 8) & 255;
    if (o < out.length) out[o++] = n & 255;
  }
  return out;
}

// Коды: Failed, InvalidArgument (MedOlmError); Aead, NoBoxForRecipient,
// NotInitialized, OutOfOrder, BadHeader, BadHash (MedCryptoError);
// остальное -> Unknown (исходный код в .nativeCode).
export const ERROR_CODES = Object.freeze([
  'Failed', 'InvalidArgument', 'Aead', 'NoBoxForRecipient', 'NotInitialized', 'OutOfOrder', 'BadHeader', 'BadHash',
]);

export class MedcoreCryptoError extends Error {
  constructor(code, message, nativeCode) {
    super(message);
    this.name = 'MedcoreCryptoError';
    this.code = code;
    this.nativeCode = nativeCode ?? code;
  }
}

export function mapError(e) {
  if (e instanceof MedcoreCryptoError) return e;
  const raw = e && typeof e.code === 'string' ? e.code : undefined;
  // Expo может добавить префикс ERR_ / оформить код в верхнем регистре; сравниваем по имени варианта.
  const known = raw && ERROR_CODES.find((c) => c === raw || c.toLowerCase() === raw.toLowerCase());
  const err = new MedcoreCryptoError(known || 'Unknown', (e && e.message) || String(e), raw);
  err.cause = e;
  return err;
}

export function createMedcoreCrypto(native) {
  const call = async (fn, ...args) => {
    try {
      return await native[fn](...args);
    } catch (e) {
      throw mapError(e);
    }
  };

  class OlmSession {
    constructor(handle) {
      this._handle = handle;
    }

    static async fromPickle(pickle, key) {
      return new OlmSession(await call('sessionFromPickle', pickle, bytesToBase64(key)));
    }

    async encrypt(plaintext) {
      const m = await call('sessionEncrypt', this._handle, bytesToBase64(plaintext));
      return { messageType: m.messageType, bytes: base64ToBytes(m.bytes) };
    }

    async decrypt(messageType, bytes) {
      return base64ToBytes(await call('sessionDecrypt', this._handle, messageType, bytesToBase64(bytes)));
    }

    pickle(key) {
      return call('sessionPickle', this._handle, bytesToBase64(key));
    }

    release() {
      return call('release', this._handle);
    }
  }

  class OlmAccount {
    constructor(handle) {
      this._handle = handle;
    }

    static async create() {
      return new OlmAccount(await call('accountCreate'));
    }

    static async fromPickle(pickle, key) {
      return new OlmAccount(await call('accountFromPickle', pickle, bytesToBase64(key)));
    }

    async identityKey() {
      return base64ToBytes(await call('accountIdentityKey', this._handle));
    }

    // Возвращает n ключей по 32 байта подряд (n * 32 байта).
    async publishOneTimeKeys(n) {
      return base64ToBytes(await call('accountPublishOneTimeKeys', this._handle, n));
    }

    async openOutbound(theirIdentity, theirOtk) {
      const h = await call('accountOpenOutbound', this._handle, bytesToBase64(theirIdentity), bytesToBase64(theirOtk));
      return new OlmSession(h);
    }

    async acceptInbound(theirIdentity, messageType, bytes) {
      const r = await call('accountAcceptInbound', this._handle, bytesToBase64(theirIdentity), messageType, bytesToBase64(bytes));
      return { session: new OlmSession(r.sessionHandle), plaintext: base64ToBytes(r.plaintext) };
    }

    pickle(key) {
      return call('accountPickle', this._handle, bytesToBase64(key));
    }

    release() {
      return call('release', this._handle);
    }
  }

  // MLS-движок (OpenMLS): сырой JSON-диспетчер нативного модуля. В моках без
  // MLS-метода возвращается null, чтобы вызывающий код явно показал отсутствие.
  const mlsInvoke = typeof native.mlsInvoke === 'function' ? (requestJson) => native.mlsInvoke(requestJson) : null;

  return { OlmAccount, OlmSession, mlsInvoke };
}
