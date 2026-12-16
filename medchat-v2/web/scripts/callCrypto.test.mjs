import test from 'node:test';
import assert from 'node:assert/strict';

import {
  generateCallKeyPair,
  deriveCallSession,
  computeSas,
  createFrameCipher,
} from '../src/services/callCrypto.js';

const CALL_ID = 'call_abc12345';

function makePair() {
  const caller = generateCallKeyPair();
  const callee = generateCallKeyPair();
  const callerSession = deriveCallSession({
    callId: CALL_ID,
    role: 'caller',
    mySecretKey: caller.secretKey,
    peerPublicKey: callee.publicKey,
  });
  const calleeSession = deriveCallSession({
    callId: CALL_ID,
    role: 'callee',
    mySecretKey: callee.secretKey,
    peerPublicKey: caller.publicKey,
  });
  return { caller, callee, callerSession, calleeSession };
}

test('звонящий и принимающий получают одинаковый SAS и встречные ключи', () => {
  const { callerSession, calleeSession } = makePair();
  assert.equal(callerSession.sas, calleeSession.sas);
  assert.match(callerSession.sas, /^\d{3} \d{3}$/);
  assert.deepEqual(callerSession.sendKeys.audio, calleeSession.recvKeys.audio);
  assert.deepEqual(callerSession.sendKeys.video, calleeSession.recvKeys.video);
  assert.deepEqual(calleeSession.sendKeys.audio, callerSession.recvKeys.audio);
  assert.notDeepEqual(callerSession.sendKeys.audio, callerSession.sendKeys.video);
  assert.notDeepEqual(callerSession.sendKeys.audio, callerSession.recvKeys.audio);
});

test('кадр шифруется, расшифровывается встречной стороной и отклоняется при подмене', () => {
  const { callerSession, calleeSession } = makePair();
  const sender = createFrameCipher({ key: callerSession.sendKeys.audio, callId: CALL_ID, kind: 'audio' });
  const receiver = createFrameCipher({ key: calleeSession.recvKeys.audio, callId: CALL_ID, kind: 'audio' });
  const plain = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
  const frame = sender.encrypt(plain);
  assert.notDeepEqual(frame.slice(12), plain);
  assert.deepEqual(receiver.decrypt(frame), plain);

  assert.throws(() => receiver.decrypt(frame), /CALL_FRAME_REPLAY/);

  const otherFrame = sender.encrypt(plain);
  const tampered = Uint8Array.from(otherFrame);
  tampered[tampered.length - 1] ^= 0xff;
  const receiver2 = createFrameCipher({ key: calleeSession.recvKeys.audio, callId: CALL_ID, kind: 'audio' });
  assert.throws(() => receiver2.decrypt(tampered), /CALL_FRAME_AUTH_FAILED/);
});

test('вид медиа и callId привязаны к кадру (AAD)', () => {
  const { callerSession, calleeSession } = makePair();
  const sender = createFrameCipher({ key: callerSession.sendKeys.audio, callId: CALL_ID, kind: 'audio' });
  const frame = sender.encrypt(new Uint8Array([9, 9, 9]));
  const wrongKind = createFrameCipher({ key: calleeSession.recvKeys.audio, callId: CALL_ID, kind: 'video' });
  assert.throws(() => wrongKind.decrypt(frame), /CALL_FRAME_AUTH_FAILED/);
  const wrongCall = createFrameCipher({ key: calleeSession.recvKeys.audio, callId: 'call_other999', kind: 'audio' });
  assert.throws(() => wrongCall.decrypt(frame), /CALL_FRAME_AUTH_FAILED/);
});

test('два кадра с одним открытым текстом получают разные nonce', () => {
  const { callerSession } = makePair();
  const sender = createFrameCipher({ key: callerSession.sendKeys.video, callId: CALL_ID, kind: 'video' });
  const plain = new Uint8Array([7, 7, 7, 7]);
  const a = sender.encrypt(plain);
  const b = sender.encrypt(plain);
  assert.notDeepEqual(a.slice(0, 12), b.slice(0, 12));
  assert.notDeepEqual(a.slice(12), b.slice(12));
});

test('нулевой общий секрет и некорректные аргументы отклоняются', () => {
  const caller = generateCallKeyPair();
  assert.throws(
    () =>
      deriveCallSession({
        callId: CALL_ID,
        role: 'caller',
        mySecretKey: caller.secretKey,
        peerPublicKey: btoa(String.fromCharCode(...new Uint8Array(32))),
      }),
    /CALL_KEY_INVALID/
  );
  assert.throws(
    () => deriveCallSession({ callId: CALL_ID, role: 'observer', mySecretKey: caller.secretKey, peerPublicKey: caller.publicKey }),
    /CALL_ROLE_INVALID/
  );
  assert.throws(
    () => createFrameCipher({ key: new Uint8Array(16), callId: CALL_ID, kind: 'audio' }),
    /CALL_KEY_INVALID/
  );
  assert.equal(
    computeSas({ callId: CALL_ID, publicKeys: ['b', 'a'] }),
    computeSas({ callId: CALL_ID, publicKeys: ['a', 'b'] })
  );
});
