// Запуск: node --test src/services/keyBackupCrypto.test.mjs (из medchat-v2/web)
// Node >= 19 отдаёт WebCrypto глобально (globalThis.crypto), поэтому здесь
// ничего подменять не нужно: тест проверяет тот же API, что и браузер.
import test from "node:test";
import assert from "node:assert/strict";
import { encryptKeyBackup, decryptKeyBackup } from "./keyBackupCrypto.js";

const hasWebCrypto = !!(globalThis.crypto && globalThis.crypto.subtle);

const PAYLOAD = JSON.stringify({
  keyId: "web-abc123",
  publicKey: "cHVibGljLWtleQ==",
  secretKey: "c2VjcmV0LWtleS1tYXRlcmlhbA==",
});

const FAST = { iterations: 600000 };

test("roundtrip: блоб расшифровывается той же фразой байт-в-байт", async () => {
  const blob = await encryptKeyBackup("correct horse battery", PAYLOAD, FAST);

  assert.equal(blob.kdf, "PBKDF2-SHA256");
  assert.equal(blob.version, 1);
  assert.equal(Buffer.from(blob.ciphertext, "base64").length, Buffer.byteLength(PAYLOAD) + 16);
  assert.equal(Buffer.from(blob.salt, "base64").length, 16);
  assert.equal(Buffer.from(blob.nonce, "base64").length, 12);
  assert.ok(!blob.ciphertext.includes("c2VjcmV0"), "шифротекст не должен содержать открытый ключ");

  assert.equal(await decryptKeyBackup("correct horse battery", blob), PAYLOAD);
});

test("чужая фраза не расшифровывает блоб", async () => {
  const blob = await encryptKeyBackup("correct horse battery", PAYLOAD, FAST);
  await assert.rejects(() => decryptKeyBackup("wrong passphrase", blob), /Неверная парольная фраза/);
});

test("подмена nonce обнаруживается тегом GCM", async () => {
  const blob = await encryptKeyBackup("correct horse battery", PAYLOAD, FAST);
  const nonce = Buffer.from(blob.nonce, "base64");
  nonce[0] ^= 0xff;
  await assert.rejects(
    () => decryptKeyBackup("correct horse battery", { ...blob, nonce: nonce.toString("base64") }),
    /Неверная парольная фраза/
  );
});

test("соль уникальна для каждой копии", async () => {
  const a = await encryptKeyBackup("correct horse battery", PAYLOAD, FAST);
  const b = await encryptKeyBackup("correct horse battery", PAYLOAD, FAST);
  assert.notEqual(a.salt, b.salt);
  assert.notEqual(a.ciphertext, b.ciphertext);
});

test("слабые параметры и короткая фраза отклоняются", async () => {
  await assert.rejects(() => encryptKeyBackup("short", PAYLOAD, FAST), /не короче 8/);
  await assert.rejects(
    () => encryptKeyBackup("correct horse battery", PAYLOAD, { iterations: 1000 }),
    /мало итераций/
  );
  await assert.rejects(
    () => decryptKeyBackup("correct horse battery", { ciphertext: "AAAA", salt: "AAAA", nonce: "AAAA", kdf: "scrypt", iterations: 600000 }),
    /Неизвестный KDF/
  );
});
