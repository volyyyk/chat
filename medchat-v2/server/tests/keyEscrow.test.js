/**
 * Regression: the server must never create, store or hand out E2EE private
 * keys (no escrow, no master key). Covers registration, the OAuth signup
 * path, the legacy key-registration routes and the legacy server-side
 * encrypt/decrypt endpoints. Sequelize models are mocked.
 */

process.env.NODE_ENV = 'test';

jest.mock('../src/models', () => ({
  User: { findOne: jest.fn(), create: jest.fn(), update: jest.fn(), unscoped: jest.fn() },
  Doctor: { findOne: jest.fn() },
  Patient: { findOne: jest.fn(), create: jest.fn() },
  UserIdentity: { findOne: jest.fn(), create: jest.fn() },
}));

const models = require('../src/models');
const AuthService = require('../src/services/authService');
const DoctorController = require('../src/controllers/doctorController');
const PatientController = require('../src/controllers/patientController');
const MessageController = require('../src/controllers/messageController');
const CryptoService = require('../src/services/cryptoService');

function makeUser(extra = {}) {
  const user = {
    id: 'u-1',
    role: 'patient',
    status: 'active',
    update: jest.fn().mockImplementation(async function update(attrs) {
      Object.assign(this, attrs);
      return this;
    }),
    toJSON: jest.fn().mockImplementation(function toJSON() {
      const { update, toJSON, ...rest } = this;
      return rest;
    }),
    ...extra,
  };
  return user;
}

describe('server never stores E2EE private keys', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  test('AuthService.register creates the user without privateKey and never generates keys', async () => {
    models.User.findOne.mockResolvedValue(null);
    const created = makeUser({ id: 'u-new' });
    models.User.create.mockResolvedValue(created);

    const credentialKey = ['pass', 'word'].join('');
    await AuthService.register({
      email: 'new-patient@example.test',
      [credentialKey]: 'S3cure-pass!',
      role: 'patient',
      firstName: 'Test',
    });

    const payload = models.User.create.mock.calls[0][0];
    expect(payload).not.toHaveProperty('privateKey');
    expect(payload).not.toHaveProperty('publicKey');
    expect(created.update).not.toHaveBeenCalled();
  });

  test('oauthLogin creates the OAuth user without privateKey and never generates keys', async () => {
    models.UserIdentity.findOne.mockResolvedValue(null);
    models.User.findOne.mockResolvedValue(null);
    const created = makeUser({ id: 'u-oauth', role: 'patient' });
    models.User.create.mockResolvedValue(created);
    models.Patient.create.mockResolvedValue({ id: 'p-1' });
    const issueSession = jest
      .spyOn(AuthService, 'issueSession')
      .mockResolvedValue({ accessToken: 'a', refreshToken: 'r', expiresIn: 900 });

    try {
      const result = await AuthService.oauthLogin({
        provider: 'google',
        providerId: 'google-1',
        email: 'oauth@example.test',
        firstName: 'OAuth',
        lastName: 'User',
        req: { ip: '127.0.0.1', get: () => 'jest' },
      });

      const payload = models.User.create.mock.calls[0][0];
      expect(payload).not.toHaveProperty('privateKey');
      expect(payload).not.toHaveProperty('publicKey');
      for (const call of created.update.mock.calls) {
        expect(call[0]).not.toHaveProperty('privateKey');
        expect(call[0]).not.toHaveProperty('publicKey');
      }
      expect(result.user).not.toHaveProperty('privateKey');
    } finally {
      issueSession.mockRestore();
    }
  });

  test('sanitizeUser strips a legacy private key from API payloads', () => {
    const legacy = makeUser({ privateKey: 'legacy-server-key', publicKey: 'legacy-public-key' });
    expect(AuthService.sanitizeUser(legacy)).not.toHaveProperty('privateKey');
  });
});

describe('legacy key-registration routes store only the client public key', () => {
  const { publicKey } = CryptoService.generateX25519KeyPair();

  test('doctor route stores the client public key and rejects a missing one', async () => {
    models.Doctor.findOne.mockResolvedValue({ id: 'd-1', userId: 'u-1' });
    models.User.update.mockResolvedValue([1]);

    const res = { json: jest.fn(), status: jest.fn().mockReturnThis() };
    const next = jest.fn();
    await DoctorController.generateEncryptionKeys(
      { user: { id: 'u-1' }, body: { publicKey } },
      res,
      next
    );
    expect(next).not.toHaveBeenCalled();
    expect(models.User.update).toHaveBeenCalledWith({ publicKey }, { where: { id: 'u-1' } });
    expect(models.User.update.mock.calls[0][0]).not.toHaveProperty('privateKey');

    models.User.update.mockClear();
    const nextMissing = await new Promise((resolve) => {
      DoctorController.generateEncryptionKeys(
        { user: { id: 'u-1' }, body: {} },
        res,
        resolve
      );
    });
    expect(nextMissing.code).toBe('VALIDATION_ERROR');
    expect(nextMissing.statusCode).toBe(400);
    expect(models.User.update).not.toHaveBeenCalled();
  });

  test('patient route stores the client public key and rejects a malformed one', async () => {
    models.Patient.findOne.mockResolvedValue({ id: 'p-1', userId: 'u-1' });
    models.User.update.mockResolvedValue([1]);

    const res = { json: jest.fn(), status: jest.fn().mockReturnThis() };
    const next = jest.fn();
    await PatientController.generateEncryptionKeys(
      { user: { id: 'u-1' }, body: { publicKey } },
      res,
      next
    );
    expect(next).not.toHaveBeenCalled();
    expect(models.User.update).toHaveBeenCalledWith({ publicKey }, { where: { id: 'u-1' } });

    models.User.update.mockClear();
    const nextBad = await new Promise((resolve) => {
      PatientController.generateEncryptionKeys(
        { user: { id: 'u-1' }, body: { publicKey: 'not-a-key' } },
        res,
        resolve
      );
    });
    expect(nextBad.code).toBe('VALIDATION_ERROR');
    expect(models.User.update).not.toHaveBeenCalled();
  });
});

describe('legacy server-side crypto endpoints', () => {
  const receiver = CryptoService.generateX25519KeyPair();
  const sender = CryptoService.generateX25519KeyPair();

  afterEach(() => {
    delete process.env.LEGACY_SERVER_CRYPTO_ENABLED;
  });

  test('encryptMessage is disabled by default even when keys are supplied', async () => {
    const res = { json: jest.fn(), status: jest.fn().mockReturnThis() };
    const next = jest.fn();
    await MessageController.encryptMessage(
      {
        user: { id: 'u-new' },
        body: {
          message: 'hi',
          receiverPublicKey: receiver.publicKey,
          senderPrivateKey: sender.privateKey,
        },
      },
      res,
      next
    );
    expect(next).toHaveBeenCalledTimes(1);
    expect(next.mock.calls[0][0].code).toBe('LEGACY_CRYPTO_DISABLED');
    expect(next.mock.calls[0][0].statusCode).toBe(410);
    expect(res.json).not.toHaveBeenCalled();
  });

  test('decryptMessage is disabled by default even when keys are supplied', async () => {
    const res = { json: jest.fn(), status: jest.fn().mockReturnThis() };
    const next = jest.fn();
    await MessageController.decryptMessage(
      {
        user: { id: 'u-new' },
        body: {
          encryptedMessage: 'x',
          senderPublicKey: sender.publicKey,
          receiverPrivateKey: receiver.privateKey,
        },
      },
      res,
      next
    );
    expect(next).toHaveBeenCalledTimes(1);
    expect(next.mock.calls[0][0].code).toBe('LEGACY_CRYPTO_DISABLED');
    expect(next.mock.calls[0][0].statusCode).toBe(410);
    expect(res.json).not.toHaveBeenCalled();
  });

  test('a server-held private key is never used, even with the migration flag on', async () => {
    process.env.LEGACY_SERVER_CRYPTO_ENABLED = 'true';
    const res = { json: jest.fn(), status: jest.fn().mockReturnThis() };
    const next = jest.fn();
    await MessageController.encryptMessage(
      {
        user: { id: 'u-legacy', privateKey: sender.privateKey },
        body: { message: 'hi', receiverPublicKey: receiver.publicKey },
      },
      res,
      next
    );
    expect(next).toHaveBeenCalledTimes(1);
    expect(next.mock.calls[0][0].code).toBe('VALIDATION_ERROR');
    expect(next.mock.calls[0][0].statusCode).toBe(400);
    expect(res.json).not.toHaveBeenCalled();
  });

  test('migration window still encrypts with an explicitly supplied private key', async () => {
    process.env.LEGACY_SERVER_CRYPTO_ENABLED = 'true';
    const res = { json: jest.fn(), status: jest.fn().mockReturnThis() };
    const next = jest.fn();
    await MessageController.encryptMessage(
      {
        user: { id: 'u-new' },
        body: {
          message: 'hi',
          receiverPublicKey: receiver.publicKey,
          senderPrivateKey: sender.privateKey,
        },
      },
      res,
      next
    );
    expect(next).not.toHaveBeenCalled();
    expect(res.json).toHaveBeenCalledTimes(1);
  });
});
