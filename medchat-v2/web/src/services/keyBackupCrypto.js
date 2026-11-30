/**
 * Key backup crypto (web-клиент)
 * Шифрует приватный ключ устройства парольной фразой пользователя, чтобы его
 * можно было перенести на другое устройство через сервер.
 *
 * Схема: PBKDF2-HMAC-SHA256 (>= 600 000 итераций, 16-байтная соль) -> ключ
 * AES-256-GCM с 12-байтным nonce. Сервер видит только соль, nonce, параметры
 * KDF и шифротекст: без парольной фразы блоб бесполезен.
 *
 * Чего эта схема не делает: она не защищает от слабой парольной фразы —
 * серверу доступен блоб для офлайн-перебора, поэтому слабую фразу подобрать
 * можно. Парольная фраза не хранится ни на сервере, ни в IndexedDB.
 */

const KDF = "PBKDF2-SHA256";
const DEFAULT_ITERATIONS = 600000;
const SALT_BYTES = 16;
const NONCE_BYTES = 12;
const VERSION = 1;

const subtle = () => (globalThis.crypto && globalThis.crypto.subtle) || null;

const toBase64 = (bytes) => {
  let binary = "";
  bytes.forEach((b) => {
    binary += String.fromCharCode(b);
  });
  return btoa(binary);
};

const fromBase64 = (value) => {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
};

async function deriveKey(passphrase, salt, iterations) {
  const s = subtle();
  if (!s) throw new Error("WebCrypto недоступен: перенос ключа невозможен");
  const material = await s.importKey("raw", new TextEncoder().encode(passphrase), "PBKDF2", false, [
    "deriveKey",
  ]);
  return s.deriveKey(
    { name: "PBKDF2", salt, iterations, hash: "SHA-256" },
    material,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"]
  );
}

/**
 * Зашифровать строку (JSON с ключом) парольной фразой.
 * Возвращает тело запроса PUT /api/keys/backup/:keyId.
 */
async function encryptKeyBackup(passphrase, plaintext, { iterations = DEFAULT_ITERATIONS } = {}) {
  if (!passphrase || passphrase.length < 8) {
    throw new Error("Парольная фраза должна быть не короче 8 символов");
  }
  if (iterations < 600000) {
    throw new Error("Слишком мало итераций PBKDF2");
  }

  const salt = globalThis.crypto.getRandomValues(new Uint8Array(SALT_BYTES));
  const nonce = globalThis.crypto.getRandomValues(new Uint8Array(NONCE_BYTES));
  const key = await deriveKey(passphrase, salt, iterations);
  const ciphertext = await subtle().encrypt(
    { name: "AES-GCM", iv: nonce },
    key,
    new TextEncoder().encode(plaintext)
  );

  return {
    version: VERSION,
    kdf: KDF,
    iterations,
    salt: toBase64(salt),
    nonce: toBase64(nonce),
    ciphertext: toBase64(new Uint8Array(ciphertext)),
  };
}

/**
 * Расшифровать блоб, полученный от GET /api/keys/backup/:keyId.
 * Бросает исключение при неверной фразе или повреждённом блобе.
 */
async function decryptKeyBackup(passphrase, blob) {
  if (!blob || !blob.ciphertext || !blob.salt || !blob.nonce) {
    throw new Error("Некорректный блоб резервной копии");
  }
  if (blob.kdf !== KDF) throw new Error("Неизвестный KDF: " + blob.kdf);
  if (!blob.iterations || blob.iterations < 600000) throw new Error("Слишком мало итераций PBKDF2");

  const key = await deriveKey(passphrase, fromBase64(blob.salt), blob.iterations);
  try {
    const plain = await subtle().decrypt(
      { name: "AES-GCM", iv: fromBase64(blob.nonce) },
      key,
      fromBase64(blob.ciphertext)
    );
    return new TextDecoder().decode(plain);
  } catch (e) {
    throw new Error("Неверная парольная фраза или повреждённая копия");
  }
}

export { encryptKeyBackup, decryptKeyBackup, DEFAULT_ITERATIONS, KDF };
