/**
 * Контракт нескольких устройств: конверт обязан содержать бокс на каждый
 * активный ключ пользователя, иначе второе устройство не прочитает текст.
 * Проверяем настоящий код encryptForRecipients из src/services/e2eCrypto.js
 * (файл — ESM без "type": "module", поэтому извлекаем функцию из исходника).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import nacl from 'tweetnacl';

const here = path.dirname(fileURLToPath(import.meta.url));
const source = fs.readFileSync(path.resolve(here, '../src/services/e2eCrypto.js'), 'utf8');
const start = source.indexOf('function deviceBoxKey');
const end = source.indexOf('async function decryptEnvelope', start);
assert.notEqual(start, -1, 'deviceBoxKey must exist');
assert.notEqual(end, -1, 'decryptEnvelope must follow encryptForRecipients');

// B64_CHARS/utf8Encode/base64ToBytes/bytesToBase64 берём из того же файла.
const helpersSource = source.slice(source.indexOf('const B64_CHARS'), source.indexOf('function deviceBoxKey'));
const full = new Function(
  'nacl',
  `${helpersSource}\n${source.slice(start, end)}; return { encryptForRecipients, deviceBoxKey };`
)({ box: nacl.box, randomBytes: nacl.randomBytes });
const { encryptForRecipients, deviceBoxKey } = full;

const b64 = (bytes) => Buffer.from(bytes).toString('base64');
const bytes = (s) => new Uint8Array(Buffer.from(s, 'base64'));
const open = (env, boxB64, secretKey) =>
  nacl.box.open(bytes(boxB64), bytes(env.nonce), bytes(env.epk), secretKey);

test('deviceBoxKey separates devices of one user', () => {
  assert.equal(deviceBoxKey('u1', 'k1'), 'u1:k1');
  assert.equal(deviceBoxKey(7, 9), '7:9');
});

test('every device of a user can open its own box', () => {
  const oldDevice = nacl.box.keyPair();
  const newDevice = nacl.box.keyPair();
  const peer = nacl.box.keyPair();
  const recipients = [
    { userId: 'me', keyId: 'old', publicKey: b64(oldDevice.publicKey) },
    { userId: 'me', keyId: 'new', publicKey: b64(newDevice.publicKey) },
    { userId: 'peer', keyId: 'p1', publicKey: b64(peer.publicKey) },
  ];

  const env = full.encryptForRecipients('привет', recipients);
  assert.ok(env, 'envelope must be built');

  for (const [userId, keyId, pair] of [
    ['me', 'old', oldDevice],
    ['me', 'new', newDevice],
    ['peer', 'p1', peer],
  ]) {
    const box = env.boxes[deviceBoxKey(userId, keyId)];
    assert.ok(box, `box for ${userId}:${keyId} missing`);
    assert.equal(Buffer.from(open(env, box, pair.secretKey)).toString('utf8'), 'привет');
  }
});

test('legacy boxes[userId] keeps the newest key for old clients', () => {
  const oldDevice = nacl.box.keyPair();
  const newDevice = nacl.box.keyPair();
  const env = full.encryptForRecipients('legacy', [
    { userId: 'me', keyId: 'old', publicKey: b64(oldDevice.publicKey) },
    { userId: 'me', keyId: 'new', publicKey: b64(newDevice.publicKey) },
  ]);

  const legacy = env.boxes.me;
  assert.ok(legacy, 'legacy box must exist');
  assert.equal(Buffer.from(open(env, legacy, newDevice.secretKey)).toString('utf8'), 'legacy');
  assert.equal(open(env, legacy, oldDevice.secretKey), null);
});

test('single-key envelopes keep the old wire shape', () => {
  const pair = nacl.box.keyPair();
  const env = full.encryptForRecipients('hi', [{ userId: 'peer', publicKey: b64(pair.publicKey) }]);
  assert.deepEqual(Object.keys(env.boxes), ['peer']);
  assert.equal(Buffer.from(open(env, env.boxes.peer, pair.secretKey)).toString('utf8'), 'hi');
});
