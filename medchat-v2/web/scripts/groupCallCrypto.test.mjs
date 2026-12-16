import test from 'node:test';
import assert from 'node:assert/strict';

import {
  computeGroupSas,
  createGroupFrameCipher,
  createGroupFrameReceiver,
  generateGroupKeyPair,
  generateSenderKey,
  openSenderKey,
  sealSenderKey,
} from '../src/services/groupCallCrypto.js';

const CALL_ID = 'grp_call_01';

function makeMembers(count) {
  return Array.from({ length: count }, (_, index) => ({
    id: `user_${index + 1}`,
    ...generateGroupKeyPair(),
  }));
}

test('sender key wraps only for the intended member and epoch', () => {
  const [alice, bob, carol] = makeMembers(3);
  const senderKey = generateSenderKey();
  const envelope = sealSenderKey({
    callId: CALL_ID,
    epoch: 1,
    senderId: alice.id,
    recipientId: bob.id,
    senderSecretKey: alice.secretKey,
    recipientPublicKey: bob.publicKey,
    senderKey,
  });

  const opened = openSenderKey({
    callId: CALL_ID,
    epoch: 1,
    senderId: alice.id,
    recipientId: bob.id,
    recipientSecretKey: bob.secretKey,
    senderPublicKey: alice.publicKey,
    envelope,
  });
  assert.deepEqual(opened, senderKey);

  assert.throws(
    () =>
      openSenderKey({
        callId: CALL_ID,
        epoch: 2,
        senderId: alice.id,
        recipientId: bob.id,
        recipientSecretKey: bob.secretKey,
        senderPublicKey: alice.publicKey,
        envelope,
      }),
    /GROUP_KEY_UNWRAP_FAILED/
  );

  assert.throws(
    () =>
      openSenderKey({
        callId: CALL_ID,
        epoch: 1,
        senderId: alice.id,
        recipientId: carol.id,
        recipientSecretKey: carol.secretKey,
        senderPublicKey: alice.publicKey,
        envelope,
      }),
    /GROUP_KEY_UNWRAP_FAILED/
  );
});

test('group frames roundtrip, reject tampering, replay and epoch mismatch', () => {
  const key = generateSenderKey();
  const cipher = createGroupFrameCipher({
    key,
    callId: CALL_ID,
    epoch: 3,
    senderId: 'user_1',
    kind: 'audio',
  });
  const receiver = createGroupFrameReceiver({
    key,
    callId: CALL_ID,
    epoch: 3,
    senderId: 'user_1',
    kind: 'audio',
  });

  const plain = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
  const frame = cipher.encrypt(plain);
  assert.deepEqual(receiver.decrypt(frame), plain);

  assert.throws(() => receiver.decrypt(frame), /GROUP_FRAME_REPLAY/);

  const tampered = cipher.encrypt(plain);
  tampered[tampered.length - 1] ^= 0xff;
  assert.throws(() => receiver.decrypt(tampered), /GROUP_FRAME_AUTH_FAILED/);

  const otherEpoch = createGroupFrameReceiver({
    key,
    callId: CALL_ID,
    epoch: 4,
    senderId: 'user_1',
    kind: 'audio',
  });
  assert.throws(() => otherEpoch.decrypt(cipher.encrypt(plain)), /GROUP_FRAME_EPOCH_MISMATCH/);
});

test('group SAS is order independent and bound to call, epoch and keys', () => {
  const [alice, bob, carol] = makeMembers(3);
  const keys = [alice.publicKey, bob.publicKey, carol.publicKey];
  const base = computeGroupSas({ callId: CALL_ID, epoch: 0, publicKeys: keys });

  assert.match(base, /^\d{3} \d{3}$/);
  assert.equal(
    computeGroupSas({ callId: CALL_ID, epoch: 0, publicKeys: [...keys].reverse() }),
    base
  );
  assert.notEqual(
    computeGroupSas({ callId: CALL_ID, epoch: 1, publicKeys: keys }),
    base
  );
  assert.notEqual(
    computeGroupSas({ callId: 'other_call', epoch: 0, publicKeys: keys }),
    base
  );
});
