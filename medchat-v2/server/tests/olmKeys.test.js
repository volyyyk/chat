/**
 * Olm one-time key upload/claim (prototype). Models are mocked.
 */

process.env.NODE_ENV = 'test';

const mockTx = { LOCK: { UPDATE: 'UPDATE' } };
jest.mock('../src/models', () => ({
  Chat: { findByPk: jest.fn() },
  ChatParticipant: { findAll: jest.fn() },
  Doctor: { findByPk: jest.fn() },
  Patient: { findByPk: jest.fn() },
  UserKey: { findOrCreate: jest.fn(), findOne: jest.fn() },
  OlmOneTimeKey: { bulkCreate: jest.fn(), count: jest.fn(), findOne: jest.fn(), destroy: jest.fn() },
  sequelize: { transaction: jest.fn((fn) => fn(mockTx)) },
}));
jest.mock('../src/utils/chatAccess', () => ({
  canAccessChat: jest.fn().mockResolvedValue(true),
}));

const models = require('../src/models');
const { canAccessChat } = require('../src/utils/chatAccess');
const KeyController = require('../src/controllers/keysController');
const { uploadOlmKeysSchema } = require('../src/validators/key');

const K = (n) => Buffer.alloc(32, n).toString('base64');
const res = () => ({ status: jest.fn().mockReturnThis(), json: jest.fn() });

describe('registerKey protocol isolation', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  test('rejects changing an existing Olm device into x25519-box', async () => {
    models.UserKey.findOrCreate.mockResolvedValue([{ algorithm: 'olm-v1' }, false]);
    models.UserKey.findOne.mockResolvedValue({ algorithm: 'olm-v1' });
    const next = jest.fn();

    await KeyController.registerKey(
      { user: { id: 'u1' }, body: { keyId: 'device-001', publicKey: K(1), algorithm: 'x25519-box' } },
      res(),
      next
    );

    expect(next.mock.calls[0][0].statusCode).toBe(409);
    expect(models.UserKey.findOne).toHaveBeenCalledWith({
      where: { userId: 'u1', keyId: 'device-001' },
      transaction: mockTx,
      lock: 'UPDATE',
    });
  });

  test('rotates an existing x25519-box key under the device row lock', async () => {
    const key = {
      algorithm: 'x25519-box',
      deviceName: 'Phone',
      update: jest.fn(),
    };
    models.UserKey.findOrCreate.mockResolvedValue([key, false]);
    models.UserKey.findOne.mockResolvedValue(key);
    const r = res();
    const next = jest.fn();

    await KeyController.registerKey(
      { user: { id: 'u1' }, body: { keyId: 'device-001', publicKey: K(2), algorithm: 'x25519-box' } },
      r,
      next
    );

    expect(next).not.toHaveBeenCalled();
    expect(key.update).toHaveBeenCalledWith(
      expect.objectContaining({ publicKey: K(2), algorithm: 'x25519-box', isActive: true }),
      { transaction: mockTx }
    );
    expect(r.status).toHaveBeenCalledWith(200);
  });
});

describe('uploadOlmKeys', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  test('registers device and dedupes one-time keys', async () => {
    models.UserKey.findOrCreate.mockResolvedValue([{}, true]);
    models.OlmOneTimeKey.count.mockResolvedValue(2);
    const r = res();
    const next = jest.fn();
    await KeyController.uploadOlmKeys(
      { user: { id: 'u1' }, body: { keyId: 'device-001', identityKey: K(1), oneTimeKeys: [K(2), K(2), K(3)] } },
      r,
      next
    );
    expect(next).not.toHaveBeenCalled();
    expect(models.OlmOneTimeKey.bulkCreate.mock.calls[0][0]).toHaveLength(2);
    expect(r.status).toHaveBeenCalledWith(201);
  });

  test('invalidates unclaimed OTKs when the Olm identity key rotates', async () => {
    const key = {
      algorithm: 'olm-v1',
      publicKey: K(1),
      update: jest.fn().mockImplementation(async (values) => Object.assign(key, values)),
    };
    models.UserKey.findOrCreate.mockResolvedValue([key, false]);
    models.UserKey.findOne.mockResolvedValue(key);
    models.OlmOneTimeKey.count.mockResolvedValue(3);
    const next = jest.fn();
    const r = res();

    await KeyController.uploadOlmKeys(
      { user: { id: 'u1' }, body: { keyId: 'device-001', identityKey: K(4), oneTimeKeys: [K(5)] } },
      r,
      next
    );

    expect(next).not.toHaveBeenCalled();
    expect(key.update).toHaveBeenCalledWith(
      { publicKey: K(4), isActive: true, lastSeenAt: expect.any(Date) },
      { transaction: mockTx }
    );
    expect(models.OlmOneTimeKey.destroy).toHaveBeenCalledWith({
      where: { userId: 'u1', keyId: 'device-001', claimedAt: null },
      transaction: mockTx,
    });
    expect(models.OlmOneTimeKey.bulkCreate).toHaveBeenCalledWith(
      [{ userId: 'u1', keyId: 'device-001', publicKey: K(5) }],
      { ignoreDuplicates: true, transaction: mockTx }
    );
    expect(r.status).toHaveBeenCalledWith(200);
  });

  test('preserves unclaimed OTKs when the identity key is unchanged', async () => {
    const key = {
      algorithm: 'olm-v1',
      publicKey: K(1),
      update: jest.fn().mockImplementation(async (values) => Object.assign(key, values)),
    };
    models.UserKey.findOrCreate.mockResolvedValue([key, false]);
    models.UserKey.findOne.mockResolvedValue(key);
    models.OlmOneTimeKey.count.mockResolvedValue(4);
    const r = res();
    const next = jest.fn();

    await KeyController.uploadOlmKeys(
      { user: { id: 'u1' }, body: { keyId: 'device-001', identityKey: K(1), oneTimeKeys: [K(6)] } },
      r,
      next
    );

    expect(next).not.toHaveBeenCalled();
    expect(models.OlmOneTimeKey.destroy).not.toHaveBeenCalled();
    expect(models.OlmOneTimeKey.bulkCreate).toHaveBeenCalledWith(
      [{ userId: 'u1', keyId: 'device-001', publicKey: K(6) }],
      { ignoreDuplicates: true, transaction: mockTx }
    );
    expect(r.json).toHaveBeenCalledWith({
      data: { keyId: 'device-001', availableOneTimeKeys: 4 },
    });
  });

  test('refuses to overwrite a non-Olm key with the same keyId', async () => {
    models.UserKey.findOrCreate.mockResolvedValue([{ algorithm: 'x25519-box' }, false]);
    models.UserKey.findOne.mockResolvedValue({ algorithm: 'x25519-box' });
    const next = jest.fn();
    await KeyController.uploadOlmKeys(
      { user: { id: 'u1' }, body: { keyId: 'device-001', identityKey: K(1), oneTimeKeys: [K(2)] } },
      res(),
      next
    );
    expect(next.mock.calls[0][0].statusCode).toBe(409);
  });

  test('schema rejects empty and oversized batches', () => {
    const base = { keyId: 'device-001', identityKey: K(1) };
    expect(uploadOlmKeysSchema.validate({ ...base, oneTimeKeys: [] }).error).toBeDefined();
    const many = Array.from({ length: 101 }, (_, i) => K(i));
    expect(uploadOlmKeysSchema.validate({ ...base, oneTimeKeys: many }).error).toBeDefined();
  });
});

describe('claimOlmKey', () => {
  const body = { userId: 'bob', keyId: 'device-bob1', claimId: 'a'.repeat(32) };
  const req = () => ({ params: { id: 'c1' }, user: { id: 'alice' }, body });

  beforeEach(() => {
    jest.clearAllMocks();
    canAccessChat.mockResolvedValue(true);
    models.Chat.findByPk.mockResolvedValue({ id: 'c1' });
    models.ChatParticipant.findAll.mockResolvedValue([{ userId: 'alice' }, { userId: 'bob' }]);
    models.UserKey.findOne.mockResolvedValue({ publicKey: K(1) });
  });

  test('hands out one key and marks it claimed', async () => {
    const row = { publicKey: K(9), update: jest.fn() };
    models.OlmOneTimeKey.findOne.mockResolvedValueOnce(null).mockResolvedValueOnce(row);
    const r = res();
    await KeyController.claimOlmKey(req(), r, jest.fn());
    expect(row.update).toHaveBeenCalledWith({
      claimedAt: expect.any(Date),
      claimId: body.claimId,
      claimedIdentityKey: K(1),
    }, { transaction: mockTx });
    expect(r.json.mock.calls[0][0].data.identityKey).toBe(K(1));
    expect(r.json.mock.calls[0][0].data.oneTimeKey).toBe(K(9));
    expect(r.json.mock.calls[0][0].data.claimId).toBe(body.claimId);
    expect(models.UserKey.findOne).toHaveBeenCalledWith({
      where: { userId: 'bob', keyId: 'device-bob1', algorithm: 'olm-v1', isActive: true },
      transaction: mockTx,
      lock: 'UPDATE',
    });
    expect(models.OlmOneTimeKey.findOne.mock.calls[0][0].lock).toBe('UPDATE');
  });

  test('retries the same claimId with the original identity snapshot after key rotation', async () => {
    const prior = {
      publicKey: K(9),
      claimedAt: new Date('2026-01-01T00:00:00.000Z'),
      claimedIdentityKey: K(1),
    };
    models.UserKey.findOne.mockResolvedValue({ publicKey: K(2) });
    models.OlmOneTimeKey.findOne.mockResolvedValue(prior);
    const r = res();
    await KeyController.claimOlmKey(req(), r, jest.fn());
    expect(models.OlmOneTimeKey.findOne).toHaveBeenCalledTimes(1);
    expect(models.OlmOneTimeKey.findOne.mock.calls[0][0].where).toEqual({
      userId: 'bob', keyId: 'device-bob1', claimId: body.claimId,
    });
    expect(r.json.mock.calls[0][0].data).toMatchObject({
      userId: 'bob', keyId: 'device-bob1', claimId: body.claimId,
      identityKey: K(1), oneTimeKey: K(9),
    });
  });

  test('does not claim an OTK when the locked device is inactive or missing', async () => {
    models.UserKey.findOne.mockResolvedValue(null);
    const next = jest.fn();

    await KeyController.claimOlmKey(req(), res(), next);

    expect(next.mock.calls[0][0].statusCode).toBe(404);
    expect(models.OlmOneTimeKey.findOne).not.toHaveBeenCalled();
  });

  test('409 when keys are exhausted', async () => {
    models.OlmOneTimeKey.findOne.mockResolvedValue(null);
    const next = jest.fn();
    await KeyController.claimOlmKey(req(), res(), next);
    expect(next.mock.calls[0][0].code).toBe('NO_ONE_TIME_KEYS');
  });

  test('403 for a user outside the chat', async () => {
    models.ChatParticipant.findAll.mockResolvedValue([{ userId: 'alice' }]);
    const next = jest.fn();
    await KeyController.claimOlmKey(req(), res(), next);
    expect(next.mock.calls[0][0].statusCode).toBe(403);
    expect(models.OlmOneTimeKey.findOne).not.toHaveBeenCalled();
  });

  test('403 when caller has no chat access', async () => {
    canAccessChat.mockResolvedValue(false);
    const next = jest.fn();
    await KeyController.claimOlmKey(req(), res(), next);
    expect(next.mock.calls[0][0].statusCode).toBe(403);
  });
});

describe('olmKeyCount', () => {
  test('returns unclaimed count for own olm device', async () => {
    models.UserKey.findOne.mockResolvedValue({ keyId: 'device-001' });
    models.OlmOneTimeKey.count.mockResolvedValue(7);
    const r = res();
    const next = jest.fn();
    await KeyController.olmKeyCount({ user: { id: 'u1' }, params: { keyId: 'device-001' } }, r, next);
    expect(next).not.toHaveBeenCalled();
    expect(models.UserKey.findOne).toHaveBeenCalledWith({
      where: { userId: 'u1', keyId: 'device-001', algorithm: 'olm-v1', isActive: true },
    });
    expect(models.OlmOneTimeKey.count).toHaveBeenCalledWith({
      where: { userId: 'u1', keyId: 'device-001', claimedAt: null },
    });
    expect(r.json).toHaveBeenCalledWith({ data: { keyId: 'device-001', availableOneTimeKeys: 7 } });
  });

  test('404 for unknown device', async () => {
    models.UserKey.findOne.mockResolvedValue(null);
    const next = jest.fn();
    await KeyController.olmKeyCount({ user: { id: 'u1' }, params: { keyId: 'nope-0001' } }, res(), next);
    expect(next.mock.calls[0][0].statusCode).toBe(404);
  });
});
