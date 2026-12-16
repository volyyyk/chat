import test from 'node:test';
import assert from 'node:assert/strict';
import nacl from 'tweetnacl';
import { sha512 } from '@noble/hashes/sha512';
import {
  TRANSFER_QR_PREFIX,
  base64ToBytes,
  bytesToBase64,
  bytesToHex,
  decryptTransferBlob,
  parseTransferQr,
  receiveWebTransfer,
  sha512Hex,
} from '../src/services/transferReceive.mjs';

function utf8Encode(text) {
  return new Uint8Array(Buffer.from(String(text), 'utf8'));
}

function encryptSnapshot(snapshot, key = nacl.randomBytes(nacl.secretbox.keyLength)) {
  const plain = utf8Encode(JSON.stringify(snapshot));
  const nonce = nacl.randomBytes(nacl.secretbox.nonceLength);
  const box = nacl.secretbox(plain, nonce, key);
  const wire = new Uint8Array(nonce.length + box.length);
  wire.set(nonce, 0);
  wire.set(box, nonce.length);
  return {
    keyB64: bytesToBase64(key),
    payload: bytesToBase64(wire),
    payloadSha512: sha512Hex(wire),
  };
}

function makeSnapshot() {
  const pair = nacl.box.keyPair();
  return {
    version: 2,
    exportedAt: '2026-12-16T00:00:00.000Z',
    keyPair: {
      keyId: 'k1',
      publicKey: bytesToBase64(pair.publicKey),
      secretKey: bytesToBase64(pair.secretKey),
      createdAt: '2026-12-01T00:00:00.000Z',
    },
    chats: [{ id: 'chat-1' }, { id: 'chat-2' }],
    messages: [{ id: 'm1' }],
    files: [{ id: 'f1' }, { id: 'f2' }],
    settings: { theme: 'quiet' },
  };
}

const TOKEN = 'a'.repeat(64);

test('parseTransferQr принимает корректный QR и отвергает чужие строки', () => {
  const key = bytesToBase64(nacl.randomBytes(nacl.secretbox.keyLength));
  const parsed = parseTransferQr(`${TRANSFER_QR_PREFIX}${TOKEN}#k=${key}`);
  assert.deepEqual(parsed, { token: TOKEN, keyB64: key });
  assert.equal(parseTransferQr('https://example.com/transfer'), null);
  assert.equal(parseTransferQr(`${TRANSFER_QR_PREFIX}short#k=${key}`), null);
  assert.equal(parseTransferQr(`${TRANSFER_QR_PREFIX}${TOKEN}`), null);
  assert.equal(parseTransferQr(`${TRANSFER_QR_PREFIX}${TOKEN}#k=AAAA`), null);
});

test('receiveWebTransfer импортирует ключи, настройки и сессию', async () => {
  const key = nacl.randomBytes(nacl.secretbox.keyLength);
  const snapshot = makeSnapshot();
  const enc = encryptSnapshot(snapshot, key);
  const calls = [];
  const res = await receiveWebTransfer({
    qrValue: `${TRANSFER_QR_PREFIX}${TOKEN}#k=${enc.keyB64}`,
    request: async (token) => {
      calls.push(['request', token]);
      return {
        user: { id: 'user-1', role: 'patient' },
        payload: enc.payload,
        payloadSha512: enc.payloadSha512,
        manifest: { chats: 2, messages: 1, files: 2, leftOnOldDevice: 0 },
      };
    },
    importKeys: async (userId, pair) => calls.push(['keys', userId, pair.publicKey]),
    applySession: async (user) => calls.push(['session', user.id]),
    saveSetting: async (k, v) => calls.push(['setting', k, v]),
  });
  assert.deepEqual(calls, [
    ['request', TOKEN],
    ['keys', 'user-1', snapshot.keyPair.publicKey],
    ['setting', 'theme', 'quiet'],
    ['session', 'user-1'],
  ]);
  assert.deepEqual(res.report, {
    keys: 1,
    settings: 1,
    chatsInSnapshot: 2,
    messagesInSnapshot: 1,
    filesInSnapshot: 2,
    leftOnOldDevice: 0,
  });
});

test('receiveWebTransfer отвергает несовпадение контрольной суммы', async () => {
  const key = nacl.randomBytes(nacl.secretbox.keyLength);
  const enc = encryptSnapshot(makeSnapshot(), key);
  let keysImported = false;
  await assert.rejects(
    receiveWebTransfer({
      qrValue: `${TRANSFER_QR_PREFIX}${TOKEN}#k=${enc.keyB64}`,
      request: async () => ({
        user: { id: 'user-1' },
        payload: enc.payload,
        payloadSha512: 'f'.repeat(128),
      }),
      importKeys: async () => { keysImported = true; },
    }),
    /Контрольная сумма/,
  );
  assert.equal(keysImported, false);
});

test('receiveWebTransfer не импортирует ключи при неверном ключе QR', async () => {
  const enc = encryptSnapshot(makeSnapshot(), nacl.randomBytes(nacl.secretbox.keyLength));
  const wrongKeyB64 = bytesToBase64(nacl.randomBytes(nacl.secretbox.keyLength));
  let keysImported = false;
  await assert.rejects(
    receiveWebTransfer({
      qrValue: `${TRANSFER_QR_PREFIX}${TOKEN}#k=${wrongKeyB64}`,
      request: async () => ({
        user: { id: 'user-1' },
        payload: enc.payload,
        payloadSha512: enc.payloadSha512,
      }),
      importKeys: async () => { keysImported = true; },
    }),
    /Не удалось расшифровать/,
  );
  assert.equal(keysImported, false);
});

test('receiveWebTransfer переводит коды ошибок сервера в понятные сообщения', async () => {
  const keyB64 = bytesToBase64(nacl.randomBytes(nacl.secretbox.keyLength));
  const qrValue = `${TRANSFER_QR_PREFIX}${TOKEN}#k=${keyB64}`;
  await assert.rejects(
    receiveWebTransfer({
      qrValue,
      request: async () => { throw Object.assign(new Error('gone'), { code: 'TRANSFER_USED' }); },
    }),
    /уже использован/,
  );
  await assert.rejects(
    receiveWebTransfer({
      qrValue,
      request: async () => { throw Object.assign(new Error('missing'), { code: 'TRANSFER_EXPIRED' }); },
    }),
    /истёк/,
  );
});

test('receiveWebTransfer отвергает снимок без ключей', async () => {
  const key = nacl.randomBytes(nacl.secretbox.keyLength);
  const enc = encryptSnapshot({ version: 2, chats: [], messages: [], files: [], settings: {} }, key);
  let keysImported = false;
  await assert.rejects(
    receiveWebTransfer({
      qrValue: `${TRANSFER_QR_PREFIX}${TOKEN}#k=${enc.keyB64}`,
      request: async () => ({
        user: { id: 'user-1' },
        payload: enc.payload,
        payloadSha512: enc.payloadSha512,
      }),
      importKeys: async () => { keysImported = true; },
    }),
    /нет ключей шифрования/,
  );
  assert.equal(keysImported, false);
});

test('decryptTransferBlob отвергает повреждённый шифротекст и усечённые данные', () => {
  const key = nacl.randomBytes(nacl.secretbox.keyLength);
  const enc = encryptSnapshot(makeSnapshot(), key);
  const wire = base64ToBytes(enc.payload);
  const tampered = new Uint8Array(wire);
  tampered[tampered.length - 1] ^= 0xff;
  assert.throws(
    () => decryptTransferBlob(bytesToBase64(tampered), enc.keyB64),
    /Не удалось расшифровать/,
  );
  assert.throws(() => decryptTransferBlob(bytesToBase64(wire.slice(0, 10)), enc.keyB64), /Повреждённые/);
  const digest = bytesToHex(sha512(utf8Encode('loomed')));
  assert.equal(digest.length, 128);
});
