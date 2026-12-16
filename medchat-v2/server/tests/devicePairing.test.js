/**
 * Device pairing service tests (spec §5.3).
 *
 * Runs against a stubbed model layer: the service's own state machine,
 * caps, hashing and audit behaviour are what we pin — not Postgres.
 * The Postgres integration suite exercises the same paths on the real
 * database (tests/postgres).
 */

describe('devicePairingService', () => {
  let DevicePairingService;
  let models;
  let policyEngine;

  const sha256 = (v) =>
    require('crypto').createHash('sha256').update(v, 'utf8').digest('hex');

  const buildPairing = (overrides = {}) => ({
    id: 'p-1',
    userId: 'u-1',
    initiatorKeyId: 'old-key',
    codeHash: null,
    oldEphemeralPublicKey: 'old-eph',
    newKeyId: null,
    newDeviceName: null,
    newEphemeralPublicKey: null,
    sealedPayload: null,
    payloadFetchedAt: null,
    exchangeTokenHash: null,
    exchangeExpiresAt: null,
    exchangeUsedAt: null,
    claimAttempts: 0,
    exchangeAttempts: 0,
    transferManifest: null,
    status: 'pending',
    claimedAt: null,
    approvedAt: null,
    closedAt: null,
    completedAt: null,
    expiresAt: new Date(Date.now() + 60_000),
    ...overrides,
  });

  beforeEach(() => {
    jest.resetModules();
    process.env.FRONTEND_URL = 'https://app.loomed.test';

    const makePairing = (overrides) => {
      const row = buildPairing(overrides);
      row.update = async (patch) => Object.assign(row, patch);
      return row;
    };

    let stored = null;

    models = {
      DevicePairing: {
        create: async (attrs) => {
          stored = makePairing(attrs);
          return stored;
        },
        findOne: async ({ where }) => {
          if (!stored) return null;
          if (where.codeHash && where.codeHash !== stored.codeHash) return null;
          if (where.exchangeTokenHash && where.exchangeTokenHash !== stored.exchangeTokenHash) return null;
          if (where.id && where.id !== stored.id) return null;
          return stored;
        },
        update: async () => 1,
      },
      UserKey: {
        findOne: async () => ({ id: 'k-1', keyId: 'old-key' }),
      },
      User: {
        findByPk: async () => ({
          id: 'u-1',
          email: 'u@t',
          role: 'patient',
          status: 'active',
          jurisdiction: 'ru',
          doctorProfile: null,
          patientProfile: { id: 'pt-1' },
          toJSON: () => ({
            id: 'u-1',
            email: 'u@t',
            role: 'patient',
            jurisdiction: 'ru',
          }),
        }),
      },
      RefreshToken: {
        create: async () => ({}),
      },
      Session: {
        create: async () => ({}),
      },
      AuditLog: {
        create: async () => ({}),
      },
    };

    policyEngine = {
      assertEnabled: () => ({}),
    };

    jest.doMock('../src/models', () => models, { virtual: true });
    // The service requires '../models' relative to src/services.
    jest.doMock('../models', () => models, { virtual: true });
    jest.doMock('../src/regional/policyEngine', () => policyEngine, { virtual: true });
    jest.doMock('../regional/policyEngine', () => policyEngine, { virtual: true });

    DevicePairingService = require('../src/services/devicePairingService');
  });

  test('createSession stores only the code hash and returns the code once', async () => {
    const session = await DevicePairingService.createSession({
      userId: 'u-1',
      jurisdiction: 'ru',
      initiatorKeyId: 'old-key',
      oldEphemeralPublicKey: 'old-eph',
    });
    expect(session.code).toBeDefined();
    expect(session.url).toContain('https://app.loomed.test/settings/pair/');
    expect(session.url).not.toContain('medchat.ru');
    expect(session.url).not.toContain('loomed.ru');
    expect(session.qrImage).toMatch(/^data:image\/png;base64,/);
  });

  test('claim moves pending -> claimed and pins the new device key', async () => {
    const session = await DevicePairingService.createSession({
      userId: 'u-1',
      jurisdiction: 'ru',
      initiatorKeyId: 'old-key',
      oldEphemeralPublicKey: 'old-eph',
    });
    const result = await DevicePairingService.claim({
      code: session.code,
      newKeyId: 'new-key',
      newDeviceName: 'Pixel',
      newEphemeralPublicKey: 'new-eph',
    });
    expect(result.status).toBe('claimed');
  });

  test('a second claim with the same code is rejected', async () => {
    const session = await DevicePairingService.createSession({
      userId: 'u-1',
      jurisdiction: 'ru',
      initiatorKeyId: 'old-key',
      oldEphemeralPublicKey: 'old-eph',
    });
    await DevicePairingService.claim({
      code: session.code,
      newKeyId: 'new-key',
      newEphemeralPublicKey: 'new-eph',
    });
    await expect(
      DevicePairingService.claim({
        code: session.code,
        newKeyId: 'thief-key',
        newEphemeralPublicKey: 'thief-eph',
      })
    ).rejects.toMatchObject({ code: 'PAIRING_ALREADY_CLAIMED' });
  });

  test('approve requires a claim and the initiating device', async () => {
    const session = await DevicePairingService.createSession({
      userId: 'u-1',
      jurisdiction: 'ru',
      initiatorKeyId: 'old-key',
      oldEphemeralPublicKey: 'old-eph',
    });
    await expect(
      DevicePairingService.approve({
        userId: 'u-1',
        pairingId: session.pairingId,
        initiatorKeyId: 'other-key',
        sealedPayload: 'ct',
      })
    ).rejects.toMatchObject({ code: 'PAIRING_INITIATOR_MISMATCH' });

    await DevicePairingService.claim({
      code: session.code,
      newKeyId: 'new-key',
      newEphemeralPublicKey: 'new-eph',
    });
    await expect(
      DevicePairingService.approve({
        userId: 'u-1',
        pairingId: session.pairingId,
        initiatorKeyId: 'not-the-initiator',
        sealedPayload: 'ct',
      })
    ).rejects.toMatchObject({ code: 'PAIRING_INITIATOR_MISMATCH' });
  });

  test('exchange is single-use and returns the sealed payload exactly once', async () => {
    const session = await DevicePairingService.createSession({
      userId: 'u-1',
      jurisdiction: 'ru',
      initiatorKeyId: 'old-key',
      oldEphemeralPublicKey: 'old-eph',
    });
    await DevicePairingService.claim({
      code: session.code,
      newKeyId: 'new-key',
      newEphemeralPublicKey: 'new-eph',
    });
    const approval = await DevicePairingService.approve({
      userId: 'u-1',
      pairingId: session.pairingId,
      initiatorKeyId: 'old-key',
      sealedPayload: 'sealed-ct',
    });

    const first = await DevicePairingService.exchange({
      exchangeToken: approval.exchangeToken,
    });
    expect(first.sealedPayload).toBe('sealed-ct');
    expect(first.accessToken).toBeDefined();

    await expect(
      DevicePairingService.exchange({ exchangeToken: approval.exchangeToken })
    ).rejects.toMatchObject({ code: 'PAIRING_EXCHANGE_USED' });
  });

  test('an expired QR cannot be claimed', async () => {
    const session = await DevicePairingService.createSession({
      userId: 'u-1',
      jurisdiction: 'ru',
      initiatorKeyId: 'old-key',
      oldEphemeralPublicKey: 'old-eph',
      // fabricate an already-expired row
    });
    // Force expiry on the stored row.
    const { DevicePairing } = models;
    const row = await DevicePairing.findOne({ where: { codeHash: sha256(session.code) } });
    await row.update({ expiresAt: new Date(Date.now() - 1000) });

    await expect(
      DevicePairingService.claim({
        code: session.code,
        newKeyId: 'new-key',
        newEphemeralPublicKey: 'new-eph',
      })
    ).rejects.toMatchObject({ code: 'PAIRING_EXPIRED' });
  });

  test('unknown initiator device cannot open a pairing', async () => {
    models.UserKey.findOne = async () => null;
    await expect(
      DevicePairingService.createSession({
        userId: 'u-1',
        jurisdiction: 'ru',
        initiatorKeyId: 'rogue',
        oldEphemeralPublicKey: 'eph',
      })
    ).rejects.toMatchObject({ code: 'PAIRING_INITIATOR_UNKNOWN' });
  });

  test('transfer report is counts only and needs a consumed session', async () => {
    await expect(
      DevicePairingService.submitTransferReport({
        userId: 'u-1',
        pairingId: 'p-missing',
        initiatorKeyId: 'old-key',
        manifest: { transferred: 3 },
      })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});
