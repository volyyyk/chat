/**
 * Device key registry: fingerprints, signing keys, rotation detection and the
 * fingerprint exposure peers rely on. Sequelize models are mocked.
 */

process.env.NODE_ENV = 'test';

jest.mock('../src/models', () => {
  const transaction = jest.fn(async (callback) => callback({ LOCK: { UPDATE: 'UPDATE' } }));
  return {
    sequelize: { transaction },
    UserKey: { findOrCreate: jest.fn(), findOne: jest.fn(), findAll: jest.fn(), update: jest.fn() },
    Chat: { findByPk: jest.fn() },
    ChatParticipant: { findAll: jest.fn(), findOne: jest.fn() },
    Doctor: { findByPk: jest.fn() },
    Patient: { findByPk: jest.fn() },
    DeviceVerification: { findOrCreate: jest.fn(), findAll: jest.fn(), destroy: jest.fn() },
  };
});

jest.mock('../src/utils/chatAccess', () => ({ canAccessChat: jest.fn() }));

const crypto = require('node:crypto');
const models = require('../src/models');
const KeysController = require('../src/controllers/keysController');
const { canAccessChat } = require('../src/utils/chatAccess');
const { keyFingerprint, signingFingerprint } = require('../src/utils/keyFingerprint');

function b64(bytes) {
  return crypto.randomBytes(bytes).toString('base64');
}

function makeKey(attrs) {
  const key = {
    id: 'k-1',
    userId: 'u-1',
    keyId: 'device-1',
    algorithm: 'x25519-box',
    signingPublicKey: null,
    previousFingerprint: null,
    rotatedAt: null,
    createdAt: new Date('2026-01-01T00:00:00Z'),
    update: jest.fn().mockImplementation(async function update(values) {
      Object.assign(this, values);
      return this;
    }),
    toJSON: jest.fn().mockImplementation(function toJSON() {
      const { update, toJSON, ...rest } = this;
      return rest;
    }),
    ...attrs,
  };
  return key;
}

function callRegister(body, user = { id: 'u-1' }) {
  const res = {
    status: jest.fn().mockReturnThis(),
    json: jest.fn(),
  };
  const next = jest.fn();
  return KeysController.registerKey({ user, body }, res, next).then(() => ({ res, next }));
}

describe('fingerprints', () => {
  test('are deterministic and cover user, keyId, algorithm and key material', () => {
    const base = { userId: 'u-1', keyId: 'device-1', algorithm: 'x25519-box', publicKey: 'AAAA' };
    expect(keyFingerprint(base)).toBe(keyFingerprint({ ...base }));
    expect(keyFingerprint(base)).not.toBe(keyFingerprint({ ...base, keyId: 'device-2' }));
    expect(keyFingerprint(base)).not.toBe(keyFingerprint({ ...base, publicKey: 'BBBB' }));
    expect(keyFingerprint(base)).not.toBe(keyFingerprint({ ...base, algorithm: 'olm-v1' }));
    expect(keyFingerprint(base)).not.toBe(keyFingerprint({ ...base, userId: 'u-2' }));
    expect(keyFingerprint(base)).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  test('signing fingerprints are null without a signing key', () => {
    expect(signingFingerprint({ userId: 'u-1', keyId: 'd', signingPublicKey: null })).toBeNull();
    expect(signingFingerprint({ userId: 'u-1', keyId: 'd', signingPublicKey: 'X' }))
      .toMatch(/^[A-Za-z0-9_-]{43}$/);
  });
});

describe('POST /api/keys registration', () => {
  beforeEach(() => jest.clearAllMocks());

  test('registers a new device with an encryption and a signing key', async () => {
    const publicKey = b64(32);
    const signingPublicKey = b64(32);
    const key = makeKey({ publicKey, signingPublicKey });
    models.UserKey.findOrCreate.mockResolvedValue([key, true]);

    const { res, next } = await callRegister({ keyId: 'device-1', publicKey, signingPublicKey });

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(201);
    const payload = res.json.mock.calls[0][0].data;
    expect(payload.fingerprint).toBe(keyFingerprint({ userId: 'u-1', keyId: 'device-1', algorithm: 'x25519-box', publicKey }));
    expect(payload.signingFingerprint).toBe(signingFingerprint({ userId: 'u-1', keyId: 'device-1', signingPublicKey }));
    expect(payload.keyChanged).toBe(false);
    expect(payload).not.toHaveProperty('privateKey');
  });

  test('rejects a signing key that is not a 32-byte Ed25519 key', async () => {
    const { res, next } = await callRegister({
      keyId: 'device-1',
      publicKey: b64(32),
      signingPublicKey: b64(16),
    });
    expect(next).toHaveBeenCalledTimes(1);
    expect(next.mock.calls[0][0].code).toBe('VALIDATION_ERROR');
    expect(models.UserKey.findOrCreate).not.toHaveBeenCalled();
    expect(res.json).not.toHaveBeenCalled();
  });

  test('detects rotation: stores the previous fingerprint, never a private key', async () => {
    const oldPublicKey = b64(32);
    const newPublicKey = b64(32);
    const key = makeKey({ publicKey: oldPublicKey });
    models.UserKey.findOrCreate.mockResolvedValue([key, false]);
    models.UserKey.findOne.mockResolvedValue(key);

    const { res, next } = await callRegister({ keyId: 'device-1', publicKey: newPublicKey });

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(200);
    const payload = res.json.mock.calls[0][0].data;
    expect(payload.keyChanged).toBe(true);
    expect(payload.previousFingerprint).toBe(
      keyFingerprint({ userId: 'u-1', keyId: 'device-1', algorithm: 'x25519-box', publicKey: oldPublicKey })
    );
    expect(res.json.mock.calls[0][0].message).toBe('Public key rotated');
    const updated = key.update.mock.calls[0][0];
    expect(updated.publicKey).toBe(newPublicKey);
    expect(updated.previousFingerprint).toBe(payload.previousFingerprint);
    expect(updated.rotatedAt).toBeInstanceOf(Date);
    expect(updated).not.toHaveProperty('privateKey');
  });

  test('keeps the existing previous fingerprint when the key is unchanged', async () => {
    const publicKey = b64(32);
    const key = makeKey({ publicKey, previousFingerprint: 'old-fingerprint' });
    models.UserKey.findOrCreate.mockResolvedValue([key, false]);
    models.UserKey.findOne.mockResolvedValue(key);

    const { res } = await callRegister({ keyId: 'device-1', publicKey });

    const payload = res.json.mock.calls[0][0].data;
    expect(payload.keyChanged).toBe(false);
    expect(payload.previousFingerprint).toBe('old-fingerprint');
    expect(key.update.mock.calls[0][0]).not.toHaveProperty('previousFingerprint');
    expect(key.update.mock.calls[0][0]).not.toHaveProperty('rotatedAt');
  });
});

describe('key directory exposure', () => {
  beforeEach(() => jest.clearAllMocks());

  test('listMyKeys adds fingerprints to every key', async () => {
    const key = makeKey({ publicKey: b64(32), signingPublicKey: b64(32) });
    models.UserKey.findAll.mockResolvedValue([key]);
    const res = { json: jest.fn() };
    const next = jest.fn();

    await KeysController.listMyKeys({ user: { id: 'u-1' } }, res, next);

    expect(next).not.toHaveBeenCalled();
    const [row] = res.json.mock.calls[0][0].data;
    expect(row.fingerprint).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(row.signingFingerprint).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(row).not.toHaveProperty('privateKey');
  });

  test('getChatKeys returns fingerprints and signing keys for chat participants', async () => {
    const chat = { id: 'c-1', doctorId: null, patientId: null };
    models.Chat.findByPk.mockResolvedValue(chat);
    canAccessChat.mockResolvedValue(true);
    models.ChatParticipant.findAll.mockResolvedValue([{ userId: 'u-1' }]);
    const key = makeKey({ publicKey: b64(32), signingPublicKey: b64(32) });
    models.UserKey.findAll.mockResolvedValue([key]);

    const res = { json: jest.fn() };
    const next = jest.fn();
    await KeysController.getChatKeys({ params: { id: 'c-1' }, user: { id: 'u-1' } }, res, next);

    expect(next).not.toHaveBeenCalled();
    const [row] = res.json.mock.calls[0][0].data;
    expect(row.fingerprint).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(row.signingPublicKey).toBe(key.signingPublicKey);
  });
});

/**
 * Safety-number confirmations: a user records that they compared numbers with
 * a peer device; the record is private, and only peers in a shared chat can be
 * verified (no device-existence probing).
 */
describe('device verification (safety numbers)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  function verificationRecord(values) {
    return {
      ...values,
      update: jest.fn().mockImplementation(async function update(next) {
        Object.assign(this, next);
        return this;
      }),
    };
  }

  function call(method, req) {
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    const next = jest.fn();
    return KeysController[method]({ user: { id: 'u-1' }, query: {}, params: {}, ...req }, res, next).then(
      () => ({ res, next })
    );
  }

  const body = {
    keyId: 'device-1',
    targetKeyId: 'peer-device-1',
    safetyNumber: '12345 67890 12345 67890 12345 67890 12345 67890 12345 67890 1234 5678',
    method: 'numeric',
  };

  function peerKeys() {
    models.UserKey.findOne
      .mockResolvedValueOnce(makeKey({ userId: 'u-1', keyId: 'device-1' }))
      .mockResolvedValueOnce(makeKey({ id: 'k-2', userId: 'u-2', keyId: 'peer-device-1' }));
  }

  test('records a confirmation for a peer device in a shared chat', async () => {
    peerKeys();
    models.ChatParticipant.findAll.mockResolvedValue([{ chatId: 'chat-1' }]);
    models.ChatParticipant.findOne.mockResolvedValue({ chatId: 'chat-1' });
    const record = verificationRecord({
      userId: 'u-1',
      keyId: 'device-1',
      targetKeyId: 'peer-device-1',
      targetUserId: 'u-2',
      safetyNumber: body.safetyNumber,
      method: 'numeric',
      verifiedAt: new Date('2026-12-01T00:00:00Z'),
    });
    models.DeviceVerification.findOrCreate.mockResolvedValue([record, true]);

    const { res, next } = await call('verifyDevice', { body });

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(201);
    expect(res.json.mock.calls[0][0].data).toMatchObject({
      keyId: 'device-1',
      targetKeyId: 'peer-device-1',
      targetUserId: 'u-2',
      method: 'numeric',
    });
  });

  test('refuses an unknown or inactive own device', async () => {
    models.UserKey.findOne.mockResolvedValue(null);
    const { next } = await call('verifyDevice', { body });
    expect(next.mock.calls[0][0].code).toBe('NOT_FOUND');
    expect(models.DeviceVerification.findOrCreate).not.toHaveBeenCalled();
  });

  test('refuses a device of a user outside the caller\'s chats', async () => {
    peerKeys();
    models.ChatParticipant.findAll.mockResolvedValue([{ chatId: 'chat-1' }]);
    models.ChatParticipant.findOne.mockResolvedValue(null);
    const { next } = await call('verifyDevice', { body });
    expect(next.mock.calls[0][0].code).toBe('NOT_FOUND');
    expect(models.DeviceVerification.findOrCreate).not.toHaveBeenCalled();
  });

  test('refuses verifying one of the caller\'s own devices', async () => {
    models.UserKey.findOne
      .mockResolvedValueOnce(makeKey({ userId: 'u-1', keyId: 'device-1' }))
      .mockResolvedValueOnce(makeKey({ userId: 'u-1', keyId: 'device-2' }));
    const { next } = await call('verifyDevice', {
      body: { ...body, targetKeyId: 'device-2' },
    });
    expect(next.mock.calls[0][0].code).toBe('NOT_FOUND');
  });

  test('lists only the caller\'s own confirmations', async () => {
    models.DeviceVerification.findAll.mockResolvedValue([
      verificationRecord({
        keyId: 'device-1',
        targetKeyId: 'peer-device-1',
        targetUserId: 'u-2',
        safetyNumber: body.safetyNumber,
        method: 'numeric',
        verifiedAt: new Date('2026-12-01T00:00:00Z'),
      }),
    ]);
    const { res, next } = await call('listVerifications', {});
    expect(next).not.toHaveBeenCalled();
    expect(models.DeviceVerification.findAll.mock.calls[0][0].where.userId).toBe('u-1');
    expect(res.json.mock.calls[0][0].data).toHaveLength(1);
  });

  test('revoking removes the caller\'s confirmation only', async () => {
    models.DeviceVerification.destroy.mockResolvedValue(1);
    const { res, next } = await call('revokeVerification', {
      params: { targetKeyId: 'peer-device-1' },
    });
    expect(next).not.toHaveBeenCalled();
    expect(models.DeviceVerification.destroy.mock.calls[0][0].where).toEqual({
      userId: 'u-1',
      targetKeyId: 'peer-device-1',
    });
    expect(res.json).toHaveBeenCalledWith({ message: 'Verification revoked' });

    models.DeviceVerification.destroy.mockResolvedValue(0);
    const missing = await call('revokeVerification', { params: { targetKeyId: 'ghost' } });
    expect(missing.next.mock.calls[0][0].code).toBe('NOT_FOUND');
  });
});

describe('hybrid PQ key registration', () => {
  beforeEach(() => jest.clearAllMocks());

  const PQ_LEN = 1216;

  test('stores the 1216-byte hybrid key and reports pqKeyChanged on rotation', async () => {
    const publicKey = b64(32);
    const pqPublicKey = b64(PQ_LEN);
    const key = makeKey({ publicKey });
    models.UserKey.findOrCreate.mockResolvedValue([key, false]);
    models.UserKey.findOne.mockResolvedValue(key);

    const { res, next } = await callRegister({ keyId: 'device-1', publicKey, pqPublicKey });

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(200);
    const payload = res.json.mock.calls[0][0].data;
    expect(payload.pqPublicKey).toBe(pqPublicKey);
    expect(payload.pqKeyChanged).toBe(true);
    expect(key.update.mock.calls[0][0].pqPublicKey).toBe(pqPublicKey);
    expect(key.update.mock.calls[0][0].rotatedAt).toBeInstanceOf(Date);
  });

  test('rejects a PQ key of the wrong length before touching the database', async () => {
    const { res, next } = await callRegister({
      keyId: 'device-1',
      publicKey: b64(32),
      pqPublicKey: b64(1088),
    });

    expect(next.mock.calls[0][0].code).toBe('VALIDATION_ERROR');
    expect(next.mock.calls[0][0].message).toContain('1216');
    expect(models.UserKey.findOrCreate).not.toHaveBeenCalled();
    expect(res.json).not.toHaveBeenCalled();
  });

  test('leaves pqPublicKey untouched when the field is absent', async () => {
    const publicKey = b64(32);
    const key = makeKey({ publicKey });
    models.UserKey.findOrCreate.mockResolvedValue([key, false]);
    models.UserKey.findOne.mockResolvedValue(key);

    await callRegister({ keyId: 'device-1', publicKey });

    expect(key.update.mock.calls[0][0]).not.toHaveProperty('pqPublicKey');
  });
});

// §5.3: новое устройство не должно появляться незаметно, поэтому список
// устройств и отзыв ключа обязаны быть привязаны к вызывающему пользователю и
// не отдавать ничего, кроме публичных материалов. Эти тесты держат границу,
// на которой будет строиться QR-сопряжение.
describe('device list and revocation are scoped to the caller', () => {
  test('listMyKeys returns only the caller keys and no private material', async () => {
    const key = makeKey({ publicKey: b64(32), signingPublicKey: b64(32), pqPublicKey: b64(1216) });
    models.UserKey.findAll.mockResolvedValue([key]);
    const res = { json: jest.fn() };
    const next = jest.fn();

    await KeysController.listMyKeys({ user: { id: 'u-1' } }, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(models.UserKey.findAll).toHaveBeenCalledWith(
      expect.objectContaining({ where: { userId: 'u-1' } })
    );
    const payload = res.json.mock.calls[0][0];
    expect(payload.data).toHaveLength(1);
    expect(payload.data[0].keyId).toBe('device-1');
    expect(payload.data[0].fingerprint).toBe(keyFingerprint(key));
    expect(JSON.stringify(payload)).not.toMatch(/privateKey|secretKey/i);
  });

  test('deactivateKey cannot revoke another account device key', async () => {
    models.UserKey.findOne.mockResolvedValue(null);
    const res = { json: jest.fn() };
    const next = jest.fn();

    await KeysController.deactivateKey({ user: { id: 'u-2' }, params: { keyId: 'device-1' } }, res, next);

    expect(models.UserKey.findOne).toHaveBeenCalledWith({ where: { userId: 'u-2', keyId: 'device-1' } });
    expect(res.json).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledTimes(1);
    expect(next.mock.calls[0][0].statusCode).toBe(404);
  });

  test('deactivateKey marks only the caller key inactive', async () => {
    const key = makeKey({ publicKey: b64(32) });
    models.UserKey.findOne.mockResolvedValue(key);
    const res = { json: jest.fn() };
    const next = jest.fn();

    await KeysController.deactivateKey({ user: { id: 'u-1' }, params: { keyId: 'device-1' } }, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(key.update).toHaveBeenCalledWith({ isActive: false });
    expect(res.json).toHaveBeenCalledWith({ message: 'Key deactivated' });
  });
});

describe('registerKeySchema keeps protocol key fields', () => {
  const { registerKeySchema } = require('../src/validators/key');

  test('accepts and preserves signingPublicKey and pqPublicKey (stripUnknown regression)', () => {
    // Web/mobile publish both halves on POST /api/keys (e2eCrypto.ensureRegisteredKey).
    // Before this test the schema silently stripped them, so the server later
    // refused v3 envelopes from a freshly registered device (E2E_SIGNATURE_REQUIRED).
    const { value, error } = registerKeySchema.validate({
      keyId: 'device-1',
      publicKey: b64(32),
      signingPublicKey: b64(32),
      pqPublicKey: b64(32 + 1184),
      deviceName: 'web',
    }, { allowUnknown: true, stripUnknown: true, convert: true });

    expect(error).toBeUndefined();
    expect(Buffer.from(value.signingPublicKey, 'base64')).toHaveLength(32);
    expect(Buffer.from(value.pqPublicKey, 'base64')).toHaveLength(32 + 1184);
  });

  test('still rejects a malformed signing or pq key', () => {
    expect(registerKeySchema.validate({ keyId: 'device-1', publicKey: b64(32), signingPublicKey: 'not-base64!!' }).error).toBeDefined();
    expect(registerKeySchema.validate({ keyId: 'device-1', publicKey: b64(32), pqPublicKey: b64(32) }).error).toBeDefined();
  });
});
