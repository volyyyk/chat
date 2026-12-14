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
    ChatParticipant: { findAll: jest.fn() },
    Doctor: { findByPk: jest.fn() },
    Patient: { findByPk: jest.fn() },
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
