import test from 'node:test';
import assert from 'node:assert/strict';

import {
  detectE2eeSupport,
  encryptFrameData,
  decryptFrameData,
  attachSendTransform,
} from '../src/services/callSession.js';
import { generateCallKeyPair, deriveCallSession, createFrameCipher } from '../src/services/callCrypto.js';

test('detectE2eeSupport требует Encoded Transform и у отправителя, и у приёмника', () => {
  const withTransforms = {
    RTCPeerConnection: function PC() {},
    RTCRtpSender: { prototype: { createEncodedStreams() {} } },
    RTCRtpReceiver: { prototype: { createEncodedStreams() {} } },
  };
  assert.equal(detectE2eeSupport(withTransforms), true);

  const senderOnly = {
    RTCPeerConnection: function PC() {},
    RTCRtpSender: { prototype: { createEncodedStreams() {} } },
    RTCRtpReceiver: { prototype: {} },
  };
  assert.equal(detectE2eeSupport(senderOnly), false);
  assert.equal(detectE2eeSupport({}), false);
});

test('без Encoded Transform отправка не начинается с явной ошибкой CALL_E2EE_UNSUPPORTED', () => {
  assert.throws(
    () => attachSendTransform({}, createFrameCipher({ key: new Uint8Array(32).fill(1), callId: 'call_abcdefgh', kind: 'audio' })),
    (error) => error.code === 'CALL_E2EE_UNSUPPORTED'
  );
});

test('кадр шифруется и расшифровывается на уровне данных кадра', () => {
  const caller = generateCallKeyPair();
  const callee = generateCallKeyPair();
  const callerSession = deriveCallSession({
    callId: 'call_abcdefgh',
    role: 'caller',
    mySecretKey: caller.secretKey,
    peerPublicKey: callee.publicKey,
  });
  const calleeSession = deriveCallSession({
    callId: 'call_abcdefgh',
    role: 'callee',
    mySecretKey: callee.secretKey,
    peerPublicKey: caller.publicKey,
  });
  const sendCipher = createFrameCipher({
    key: callerSession.sendKeys.audio,
    callId: 'call_abcdefgh',
    kind: 'audio',
  });
  const recvCipher = createFrameCipher({
    key: calleeSession.recvKeys.audio,
    callId: 'call_abcdefgh',
    kind: 'audio',
  });
  const frame = { data: new Uint8Array([10, 20, 30, 40]).buffer };
  encryptFrameData(sendCipher, frame);
  assert.notDeepEqual(new Uint8Array(frame.data), new Uint8Array([10, 20, 30, 40]));
  decryptFrameData(recvCipher, frame);
  assert.deepEqual(new Uint8Array(frame.data), new Uint8Array([10, 20, 30, 40]));
});
