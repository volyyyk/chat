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

test('sender key AAD cannot be collided through separator characters in IDs', () => {
  const [alice, bob] = makeMembers(2);
  const senderKey = generateSenderKey();
  const envelope = sealSenderKey({
    callId: CALL_ID,
    epoch: 1,
    senderId: 'a:b',
    recipientId: 'c',
    senderKey,
    senderSecretKey: alice.secretKey,
    recipientPublicKey: bob.publicKey,
  });
  assert.throws(
    () =>
      openSenderKey({
        callId: CALL_ID,
        epoch: 1,
        senderId: 'a',
        recipientId: 'b:c',
        envelope,
        senderPublicKey: alice.publicKey,
        recipientSecretKey: bob.secretKey,
      }),
    /GROUP_KEY_UNWRAP_FAILED/
  );
  assert.deepEqual(
    openSenderKey({
      callId: CALL_ID,
      epoch: 1,
      senderId: 'a:b',
      recipientId: 'c',
      envelope,
      senderPublicKey: alice.publicKey,
      recipientSecretKey: bob.secretKey,
    }),
    senderKey
  );
});

test('replay protection keeps old nonces rejected after a long frame sequence', () => {
  const key = generateSenderKey();
  const cipher = createGroupFrameCipher({
    key,
    callId: CALL_ID,
    epoch: 1,
    senderId: 'user_1',
    kind: 'video',
  });
  const receiver = createGroupFrameReceiver({
    key,
    callId: CALL_ID,
    epoch: 1,
    senderId: 'user_1',
    kind: 'video',
  });
  const first = cipher.encrypt(new Uint8Array([1]));
  const second = cipher.encrypt(new Uint8Array([2]));
  assert.deepEqual(receiver.decrypt(second), new Uint8Array([2]));
  assert.deepEqual(receiver.decrypt(first), new Uint8Array([1]));
  assert.throws(() => receiver.decrypt(first), /GROUP_FRAME_REPLAY/);
  for (let index = 0; index < 8300; index += 1) {
    receiver.decrypt(cipher.encrypt(new Uint8Array([index & 0xff])));
  }
  assert.throws(() => receiver.decrypt(first), /GROUP_FRAME_REPLAY/);
  assert.throws(() => receiver.decrypt(second), /GROUP_FRAME_REPLAY/);
});

test('group SAS rejects malformed public keys', () => {
  const [alice, bob] = makeMembers(2);
  assert.throws(
    () => computeGroupSas({ callId: CALL_ID, epoch: 0, publicKeys: [alice.publicKey, 'not-a-key'] }),
    /GROUP_KEY_INVALID/
  );
  assert.throws(
    () =>
      computeGroupSas({
        callId: CALL_ID,
        epoch: 0,
        publicKeys: [alice.publicKey, bob.publicKey.slice(0, 43)],
      }),
    /GROUP_KEY_INVALID/
  );
});
