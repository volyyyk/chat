/**
 * ChatController.sendMessage with an olm-v1 E2E envelope.
 * Models and payment service are mocked; no database is used.
 */

process.env.NODE_ENV = 'test';

jest.mock('../src/models', () => ({
  Chat: { findByPk: jest.fn() },
  Message: { create: jest.fn(), findByPk: jest.fn() },
  Doctor: {},
  Patient: {},
  Clinic: {},
  User: {},
  UserKey: { findOne: jest.fn().mockResolvedValue(null), findAll: jest.fn().mockResolvedValue([]) },
  File: { update: jest.fn(), findAll: jest.fn().mockResolvedValue([]) },
  MessageDelivery: { bulkCreate: jest.fn().mockResolvedValue([]) },
  FileDelivery: { bulkCreate: jest.fn().mockResolvedValue([]) },
  Sequelize: { literal: jest.fn((s) => s), Op: { in: 'in' } },
}));
jest.mock('../src/utils/chatAccess', () => ({
  canAccessChat: jest.fn().mockResolvedValue(true),
}));
jest.mock('../src/services/paymentService', () => ({
  resolveMessageFree: jest.fn().mockResolvedValue({ isFree: true, reason: 'test' }),
}));

const models = require('../src/models');
const ChatController = require('../src/controllers/chatController');

function olmEnvelope(overrides = {}) {
  return {
    v: 1,
    alg: 'olm-v1',
    from: 'sender-key-1',
    boxes: { u1: 'QUJD+/==', u2: 'REVG' },
    types: { u1: 1, u2: 0 },
    ...overrides,
  };
}

function run(body) {
  const req = {
    params: { id: 'chat-1' },
    body,
    user: { id: 'u1', role: 'patient' },
    app: { get: () => null },
  };
  const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
  const next = jest.fn();
  return ChatController.sendMessage(req, res, next).then(() => ({ res, next }));
}

describe('sendMessage with olm-v1 envelope', () => {
  beforeEach(() => {
    process.env.E2E_REQUIRED = 'true';
    models.Chat.findByPk.mockResolvedValue({
      id: 'chat-1',
      doctor: { userId: 'u2' },
      patient: { userId: 'u1' },
      update: jest.fn().mockResolvedValue(undefined),
    });
    models.Message.create.mockReset().mockResolvedValue({ id: 'm1' });
    models.Message.findByPk.mockReset().mockResolvedValue({ id: 'm1', toJSON: () => ({ id: 'm1' }) });
  });
  afterEach(() => {
    delete process.env.E2E_REQUIRED;
  });

  test('valid olm-v1 envelope is stored as-is in metadata.e2e', async () => {
    const envelope = olmEnvelope();
    const { res, next } = await run({ type: 'text', envelope });
    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(201);
    expect(models.Message.create).toHaveBeenCalledTimes(1);
    const arg = models.Message.create.mock.calls[0][0];
    expect(arg.isEncrypted).toBe(true);
    expect(arg.content).toBe('');
    expect(arg.metadata).toEqual({ e2e: envelope });
    expect(arg.metadata.e2e).toBe(envelope);
  });

  test('envelope without a box for the sender is rejected', async () => {
    const { next } = await run({
      type: 'text',
      envelope: olmEnvelope({ boxes: { u2: 'REVG' }, types: { u2: 0 } }),
    });
    const err = next.mock.calls[0][0];
    expect(err.statusCode).toBe(400);
    expect(err.message).toMatch(/sender/);
    expect(models.Message.create).not.toHaveBeenCalled();
  });

  test('E2E envelope must include ciphertext for every chat participant', async () => {
    const { next } = await run({
      type: 'text',
      envelope: olmEnvelope({ boxes: { u1: 'QUJD+/==' }, types: { u1: 1 } }),
    });
    const err = next.mock.calls[0][0];
    expect(err.statusCode).toBe(400);
    expect(err.code).toBe('E2E_ENVELOPE_INCOMPLETE');
    expect(models.Message.create).not.toHaveBeenCalled();
  });

  test('invalid olm-v1 envelope (types mismatch) is rejected and not stored', async () => {
    const { next } = await run({
      type: 'text',
      envelope: olmEnvelope({ types: { u1: 1 } }),
    });
    const err = next.mock.calls[0][0];
    expect(err.statusCode).toBe(400);
    expect(err.code).toBe('VALIDATION_ERROR');
    expect(models.Message.create).not.toHaveBeenCalled();
  });

  test('plaintext content together with olm-v1 envelope is rejected', async () => {
    const { next } = await run({ type: 'text', content: 'synthetic', envelope: olmEnvelope() });
    expect(next.mock.calls[0][0].code).toBe('VALIDATION_ERROR');
    expect(models.Message.create).not.toHaveBeenCalled();
  });
});

describe('sendMessage sender authentication (signed envelopes)', () => {
  const crypto = require('node:crypto');
  const { canonicalEnvelopeBytes } = require('../src/utils/envelopeSignature');

  function signingKeyPair() {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
    return {
      publicKey: publicKey.export({ type: 'spki', format: 'der' }).subarray(12).toString('base64'),
      privateKey,
    };
  }

  function signed(device, overrides = {}) {
    const envelope = olmEnvelope({ v: 2, from: 'sender-key-1', ...overrides });
    const sig = crypto
      .sign(null, canonicalEnvelopeBytes(envelope), device.privateKey)
      .toString('base64');
    return { ...envelope, sig };
  }

  const device = signingKeyPair();

  beforeEach(() => {
    process.env.E2E_REQUIRED = 'true';
    models.Chat.findByPk.mockResolvedValue({
      id: 'chat-1',
      doctor: { userId: 'u2' },
      patient: { userId: 'u1' },
      update: jest.fn().mockResolvedValue(undefined),
    });
    models.Message.create.mockReset().mockResolvedValue({ id: 'm1' });
    models.Message.findByPk.mockReset().mockResolvedValue({ id: 'm1', toJSON: () => ({ id: 'm1' }) });
    models.UserKey.findOne.mockResolvedValue({
      userId: 'u1',
      keyId: 'sender-key-1',
      publicKey: 'unused',
      algorithm: 'olm-v1',
      signingPublicKey: device.publicKey,
    });
  });
  afterEach(() => {
    delete process.env.E2E_REQUIRED;
    models.UserKey.findOne.mockResolvedValue(null);
  });

  test('accepts a v2 envelope whose signature verifies', async () => {
    const { res, next } = await run({ type: 'text', envelope: signed(device) });
    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(201);
    expect(models.Message.create).toHaveBeenCalledTimes(1);
  });

  test('rejects a v2 envelope whose ciphertext was altered after signing', async () => {
    const envelope = signed(device);
    envelope.boxes = { u1: 'QUJD+/==', u2: 'TUFMT1I=' };
    const { next } = await run({ type: 'text', envelope });
    const err = next.mock.calls[0][0];
    expect(err.statusCode).toBe(400);
    expect(err.code).toBe('E2E_SIGNATURE_INVALID');
    expect(models.Message.create).not.toHaveBeenCalled();
  });

  test('rejects a v2 envelope from a device without a registered signing key', async () => {
    models.UserKey.findOne.mockResolvedValue(null);
    const { next } = await run({ type: 'text', envelope: signed(device) });
    expect(next.mock.calls[0][0].code).toBe('E2E_SIGNATURE_UNKNOWN_KEY');
    expect(models.Message.create).not.toHaveBeenCalled();
  });

  test('a device with a signing key cannot fall back to unsigned v1 (no downgrade)', async () => {
    const { next } = await run({ type: 'text', envelope: olmEnvelope() });
    expect(next.mock.calls[0][0].code).toBe('E2E_SIGNATURE_REQUIRED');
    expect(models.Message.create).not.toHaveBeenCalled();
  });

  test('legacy v1 from a device without a signing key still works', async () => {
    models.UserKey.findOne.mockResolvedValue(null);
    const { res, next } = await run({ type: 'text', envelope: olmEnvelope() });
    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(201);
  });
});

/**
 * Protocol v3 over the chat send path: one envelope per recipient DEVICE,
 * Ed25519-signed, covering every active device. Real signatures, no stubs.
 */
describe('sendMessage with a v3 device bundle', () => {
  const nacl = require('tweetnacl');
  const { envelopeV3SignedBytes } = require('../src/utils/envelopeV3');

  const seed = Buffer.alloc(32, 0x11);
  const sender = nacl.sign.keyPair.fromSeed(seed);
  const senderSigningKey = Buffer.from(sender.publicKey).toString('base64');

  function deviceEnvelope(overrides = {}) {
    const base = {
      v: 3,
      alg: 'x25519-xchacha20poly1305-ed25519',
      chat: 'chat-1',
      fromUser: 'u1',
      from: 'alice-1',
      to: 'bob-1',
      seq: 1,
      epk: Buffer.alloc(32, 1).toString('base64'),
      nonce: Buffer.alloc(24, 2).toString('base64'),
      ct: Buffer.alloc(32, 3).toString('base64'),
      ...overrides,
    };
    const sig = Buffer.from(
      nacl.sign.detached(envelopeV3SignedBytes(base), sender.secretKey)
    ).toString('base64');
    return { ...base, sig };
  }

  function bundle(envelopes) {
    return { v: 3, envelopes };
  }

  function devices(extra = []) {
    return [
      {
        userId: 'u1',
        keyId: 'alice-1',
        publicKey: 'x',
        algorithm: 'x25519-box',
        signingPublicKey: senderSigningKey,
      },
      { userId: 'u2', keyId: 'bob-1', publicKey: 'y', algorithm: 'x25519-box', signingPublicKey: null },
      ...extra,
    ];
  }

  beforeEach(() => {
    process.env.E2E_REQUIRED = 'true';
    models.Chat.findByPk.mockResolvedValue({
      id: 'chat-1',
      doctor: { userId: 'u2' },
      patient: { userId: 'u1' },
      update: jest.fn().mockResolvedValue(undefined),
    });
    models.Message.create.mockReset().mockResolvedValue({ id: 'm1' });
    models.Message.findByPk.mockReset().mockResolvedValue({ id: 'm1', toJSON: () => ({ id: 'm1' }) });
    models.UserKey.findAll.mockReset().mockResolvedValue(devices());
  });
  afterEach(() => {
    delete process.env.E2E_REQUIRED;
  });

  test('a signed bundle covering every device is stored', async () => {
    const envelope = bundle([deviceEnvelope()]);
    const { res, next } = await run({ type: 'text', envelope });
    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(201);
    const arg = models.Message.create.mock.calls[0][0];
    expect(arg.isEncrypted).toBe(true);
    expect(arg.content).toBe('');
    expect(arg.metadata.e2e).toEqual(envelope);
  });

  test('a tampered ciphertext breaks the signature and is rejected', async () => {
    const envelope = deviceEnvelope();
    envelope.ct = Buffer.alloc(32, 4).toString('base64');
    const { next } = await run({ type: 'text', envelope: bundle([envelope]) });
    expect(next.mock.calls[0][0].code).toBe('E2E_SIGNATURE_INVALID');
    expect(models.Message.create).not.toHaveBeenCalled();
  });

  test('a bundle that skips an active device is rejected', async () => {
    models.UserKey.findAll.mockResolvedValue(
      devices([
        { userId: 'u2', keyId: 'bob-2', publicKey: 'z', algorithm: 'x25519-box', signingPublicKey: null },
      ])
    );
    const { next } = await run({ type: 'text', envelope: bundle([deviceEnvelope()]) });
    const err = next.mock.calls[0][0];
    expect(err.code).toBe('E2E_DEVICE_UNCOVERED');
    expect(err.message).toContain('bob-2');
    expect(models.Message.create).not.toHaveBeenCalled();
  });

  test('an envelope for an unknown device is rejected', async () => {
    const { next } = await run({
      type: 'text',
      envelope: bundle([deviceEnvelope({ to: 'carol-9' })]),
    });
    expect(next.mock.calls[0][0].code).toBe('E2E_UNKNOWN_DEVICE');
    expect(models.Message.create).not.toHaveBeenCalled();
  });

  test('an envelope bound to another chat is rejected', async () => {
    const { next } = await run({
      type: 'text',
      envelope: bundle([deviceEnvelope({ chat: 'chat-2' })]),
    });
    expect(next.mock.calls[0][0].code).toBe('E2E_ENVELOPE_MISBOUND');
    expect(models.Message.create).not.toHaveBeenCalled();
  });

  test('a classic envelope for a hybrid-capable device is rejected', async () => {
    models.UserKey.findAll.mockResolvedValue([
      {
        userId: 'u1',
        keyId: 'alice-1',
        publicKey: 'x',
        algorithm: 'x25519-box',
        signingPublicKey: senderSigningKey,
      },
      {
        userId: 'u2',
        keyId: 'bob-1',
        publicKey: 'y',
        algorithm: 'pqxdh-mlkem768-x25519',
        signingPublicKey: null,
      },
    ]);
    const { next } = await run({ type: 'text', envelope: bundle([deviceEnvelope()]) });
    expect(next.mock.calls[0][0].code).toBe('E2E_DOWNGRADE_REJECTED');
    expect(models.Message.create).not.toHaveBeenCalled();
  });

  test('a hybrid envelope to a hybrid-capable device is accepted', async () => {
    const pqct = Buffer.alloc(1121, 0);
    pqct[0] = 1;
    const hybrid = deviceEnvelope({
      alg: 'pqxdh-mlkem768-x25519-xchacha20poly1305-ed25519',
      pqct: pqct.toString('base64'),
    });
    models.UserKey.findAll.mockResolvedValue([
      {
        userId: 'u1',
        keyId: 'alice-1',
        publicKey: 'x',
        algorithm: 'x25519-box',
        signingPublicKey: senderSigningKey,
      },
      {
        userId: 'u2',
        keyId: 'bob-1',
        publicKey: 'y',
        algorithm: 'pqxdh-mlkem768-x25519',
        signingPublicKey: null,
      },
    ]);
    const { res, next } = await run({ type: 'text', envelope: bundle([hybrid]) });
    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(201);
    expect(models.Message.create.mock.calls[0][0].metadata.e2e.envelopes[0].pqct).toBe(
      pqct.toString('base64')
    );
  });
});
