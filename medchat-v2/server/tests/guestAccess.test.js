'use strict';

/**
 * Гостевой доступ (Seamless Access): выдача, отзыв и погашение QR,
 * ограничение гостевой области и адаптер клинической системы.
 *
 * Проверяем поведение, а не количество вызовов: отзыв прежнего QR при
 * выдаче нового, запрет чужой клиники, fail-closed на отозванный и
 * просроченный токен, отбрасывание персональных полей из записи МИС.
 */

jest.mock('../src/models', () => ({
  Doctor: { findByPk: jest.fn() },
  Clinic: {},
  ChatInvite: { update: jest.fn(), create: jest.fn(), findOne: jest.fn() },
  AuditLog: { create: jest.fn() },
}));

const models = require('../src/models');
const guestAccess = require('../src/services/guestAccessService');
const clinicalRecordsAdapter = require('../src/services/clinicalRecordsAdapter');
const { requireFullAccount } = require('../src/middleware/guestScope');

const ACTIVE_DOCTOR = {
  id: 'doc-1',
  clinicId: 'clinic-1',
  user: { id: 'user-doc', status: 'active', fullName: 'Ирина Соколова' },
  clinic: { id: 'clinic-1', name: 'Клиника на Пресне' },
};

function makeInvite(overrides) {
  const invite = {
    id: 'inv-1',
    token: 'a'.repeat(64),
    doctorId: 'doc-1',
    clinicId: 'clinic-1',
    source: 'clinic_qr',
    issuedByUserId: 'user-admin',
    appointmentId: null,
    externalRecordId: null,
    expiresAt: new Date(Date.now() + 7 * 24 * 3600 * 1000),
    revokedAt: null,
    usedAt: null,
    guestUserId: null,
    update: jest.fn(async function update(patch) {
      Object.assign(this, patch);
      return this;
    }),
  };
  return Object.assign(invite, overrides || {});
}

const ORIGINAL_FRONTEND_URL = process.env.FRONTEND_URL;
const TEST_FRONTEND_URL = 'https://app.loomed.test';

beforeEach(() => {
  jest.clearAllMocks();
  process.env.FRONTEND_URL = TEST_FRONTEND_URL;
  models.AuditLog.create.mockResolvedValue({ id: 'audit-1' });
  models.ChatInvite.update.mockResolvedValue([0]);
  models.ChatInvite.create.mockImplementation(async (row) => makeInvite({ ...row, id: 'inv-new' }));
});

afterAll(() => {
  if (ORIGINAL_FRONTEND_URL === undefined) delete process.env.FRONTEND_URL;
  else process.env.FRONTEND_URL = ORIGINAL_FRONTEND_URL;
});

describe('выдача приглашения', () => {
  test('ссылка и QR строятся от FRONTEND_URL, а не от устаревшего домена', async () => {
    models.Doctor.findByPk.mockResolvedValue(ACTIVE_DOCTOR);
    const result = await guestAccess.issueInvite({ doctorId: 'doc-1', source: 'doctor_qr' });

    expect(result.inviteUrl).toBe(`${TEST_FRONTEND_URL}/connect?token=${result.token}`);
    expect(result.inviteUrl).not.toContain('medchat.ru');
    expect(result.inviteUrl).not.toContain('loomed.ru');
  });

  test('без FRONTEND_URL выдаёт диагностическую ошибку и не создаёт приглашение', async () => {
    delete process.env.FRONTEND_URL;
    models.Doctor.findByPk.mockResolvedValue(ACTIVE_DOCTOR);

    await expect(guestAccess.issueInvite({ doctorId: 'doc-1' })).rejects.toMatchObject({
      statusCode: 500,
      code: 'FRONTEND_URL_NOT_CONFIGURED',
    });
    expect(models.ChatInvite.create).not.toHaveBeenCalled();
  });
});

describe('выдача приглашения', () => {
  test('отзывает прежний неиспользованный QR той же области', async () => {
    models.Doctor.findByPk.mockResolvedValue(ACTIVE_DOCTOR);

    await guestAccess.issueInvite({
      doctorId: 'doc-1',
      clinicId: 'clinic-1',
      issuedByUserId: 'user-admin',
      source: 'clinic_qr',
    });

    expect(models.ChatInvite.update).toHaveBeenCalledTimes(1);
    const [patch, options] = models.ChatInvite.update.mock.calls[0];
    expect(patch.revokedAt).toBeInstanceOf(Date);
    expect(options.where).toEqual(
      expect.objectContaining({ doctorId: 'doc-1', clinicId: 'clinic-1', revokedAt: null, usedAt: null })
    );
  });

  test('токен — 64 hex-символа и не содержит данных пациента', async () => {
    models.Doctor.findByPk.mockResolvedValue(ACTIVE_DOCTOR);
    const result = await guestAccess.issueInvite({ doctorId: 'doc-1', source: 'doctor_qr' });

    expect(result.token).toMatch(/^[a-f0-9]{64}$/);
    expect(result.inviteUrl).toContain('/connect?token=' + result.token);
    expect(result.qrImage.startsWith('data:image/png;base64,')).toBe(true);
    const created = models.ChatInvite.create.mock.calls[0][0];
    expect(Object.keys(created).sort()).toEqual([
      'appointmentId', 'clinicId', 'doctorId', 'expiresAt', 'externalRecordId',
      'issuedByUserId', 'source', 'token',
    ]);
  });

  test('записывает аудит создания с контекстом клиники', async () => {
    models.Doctor.findByPk.mockResolvedValue(ACTIVE_DOCTOR);
    await guestAccess.issueInvite({
      doctorId: 'doc-1',
      clinicId: 'clinic-1',
      issuedByUserId: 'user-admin',
      source: 'clinic_qr',
    });

    const entry = models.AuditLog.create.mock.calls[0][0];
    expect(entry.action).toBe('guest_invite.created');
    expect(entry.entityType).toBe('chat_invite');
    expect(entry.clinicId).toBe('clinic-1');
    expect(entry.userId).toBe('user-admin');
  });

  test('отказ, если врач неактивен', async () => {
    models.Doctor.findByPk.mockResolvedValue({
      ...ACTIVE_DOCTOR,
      user: { ...ACTIVE_DOCTOR.user, status: 'blocked' },
    });
    await expect(guestAccess.issueInvite({ doctorId: 'doc-1' })).rejects.toMatchObject({
      statusCode: 404,
    });
    expect(models.ChatInvite.create).not.toHaveBeenCalled();
  });

  test('отказ, если врач из другой клиники', async () => {
    models.Doctor.findByPk.mockResolvedValue({ ...ACTIVE_DOCTOR, clinicId: 'clinic-other' });
    await expect(
      guestAccess.issueInvite({ doctorId: 'doc-1', clinicId: 'clinic-1' })
    ).rejects.toMatchObject({ statusCode: 403 });
  });

  test('непроверенный источник отклоняется', async () => {
    await expect(
      guestAccess.issueInvite({ doctorId: 'doc-1', source: 'carrier_pigeon' })
    ).rejects.toMatchObject({ statusCode: 400 });
  });

  test('сбой аудита не блокирует выдачу QR', async () => {
    models.Doctor.findByPk.mockResolvedValue(ACTIVE_DOCTOR);
    models.AuditLog.create.mockRejectedValue(new Error('audit sink down'));
    const spy = jest.spyOn(console, 'error').mockImplementation(() => {});

    const result = await guestAccess.issueInvite({ doctorId: 'doc-1', source: 'doctor_qr' });
    expect(result.token).toHaveLength(64);
    spy.mockRestore();
  });
});

describe('сроки', () => {
  test('срок приглашения ограничен 1..90 днями', () => {
    expect(guestAccess.inviteTtlDays(0)).toBe(1);
    expect(guestAccess.inviteTtlDays(500)).toBe(90);
    expect(guestAccess.inviteTtlDays(undefined)).toBe(7);
  });

  test('гостевая сессия 30 дней по умолчанию и не больше 90', () => {
    delete process.env.GUEST_SESSION_TTL_DAYS;
    expect(guestAccess.guestSessionTtlDays()).toBe(30);
    process.env.GUEST_SESSION_TTL_DAYS = '365';
    expect(guestAccess.guestSessionTtlDays()).toBe(90);
    delete process.env.GUEST_SESSION_TTL_DAYS;
  });
});

describe('отзыв', () => {
  test('проставляет revokedAt и пишет аудит', async () => {
    const invite = makeInvite();
    await guestAccess.revokeInvite(invite, { actorUserId: 'user-admin' });

    expect(invite.revokedAt).toBeInstanceOf(Date);
    expect(models.AuditLog.create.mock.calls[0][0].action).toBe('guest_invite.revoked');
  });

  test('повторный отзыв не пишет второй аудит', async () => {
    const invite = makeInvite({ revokedAt: new Date() });
    await guestAccess.revokeInvite(invite);
    expect(models.AuditLog.create).not.toHaveBeenCalled();
  });
});

describe('погашение токена', () => {
  test('битый токен — 400 без обращения к базе', async () => {
    await expect(guestAccess.findRedeemableInvite('short')).rejects.toMatchObject({
      statusCode: 400,
    });
    expect(models.ChatInvite.findOne).not.toHaveBeenCalled();
  });

  test('отозванный токен — 410 INVITE_REVOKED', async () => {
    models.ChatInvite.findOne.mockResolvedValue(makeInvite({ revokedAt: new Date() }));
    await expect(guestAccess.findRedeemableInvite('a'.repeat(64))).rejects.toMatchObject({
      statusCode: 410,
      code: 'INVITE_REVOKED',
    });
  });

  test('просроченный токен — 410 INVITE_EXPIRED', async () => {
    models.ChatInvite.findOne.mockResolvedValue(
      makeInvite({ expiresAt: new Date(Date.now() - 1000) })
    );
    await expect(guestAccess.findRedeemableInvite('a'.repeat(64))).rejects.toMatchObject({
      code: 'INVITE_EXPIRED',
    });
  });

  test('живой токен возвращает приглашение с врачом', async () => {
    const invite = makeInvite({ doctor: ACTIVE_DOCTOR });
    models.ChatInvite.findOne.mockResolvedValue(invite);
    await expect(guestAccess.findRedeemableInvite('A'.repeat(64))).resolves.toBe(invite);
    expect(models.ChatInvite.findOne.mock.calls[0][0].where.token).toBe('a'.repeat(64));
  });
});

describe('гостевая область', () => {
  function run(user) {
    const next = jest.fn();
    requireFullAccount()({ user }, {}, next);
    return next;
  }

  test('гость получает 403 GUEST_SCOPE_LIMITED', () => {
    const next = run({ id: 'u', isGuest: true });
    const error = next.mock.calls[0][0];
    expect(error.statusCode).toBe(403);
    expect(error.code).toBe('GUEST_SCOPE_LIMITED');
  });

  test('обычный пациент проходит', () => {
    const next = run({ id: 'u', isGuest: false });
    expect(next).toHaveBeenCalledWith();
  });
});

describe('адаптер клинической системы', () => {
  test('персональные и медицинские поля отбрасываются', () => {
    const { request, dropped } = clinicalRecordsAdapter.normalizeRecord(
      {
        doctorId: 'doc-1',
        externalRecordId: 'mis-778',
        patientName: 'Петров Пётр',
        phone: '+79990000000',
        diagnosis: 'J06.9',
        slotStartsAt: '2026-12-16T09:30:00Z',
      },
      { clinicId: 'clinic-1' }
    );

    expect(request).toEqual({
      doctorId: 'doc-1',
      externalRecordId: 'mis-778',
      slotStartsAt: '2026-12-16T09:30:00Z',
      clinicId: 'clinic-1',
      source: 'mis_import',
    });
    expect(dropped.sort()).toEqual(['diagnosis', 'patientName', 'phone']);
  });

  test('запись без врача или без клиники не принимается', () => {
    expect(() => clinicalRecordsAdapter.normalizeRecord({}, { clinicId: 'c' })).toThrow();
    expect(() => clinicalRecordsAdapter.normalizeRecord({ doctorId: 'd' }, {})).toThrow();
  });

  test('адаптер вендора не может протащить лишние поля', async () => {
    clinicalRecordsAdapter.registerAdapter('vendor-x', async () => ({
      doctorId: 'doc-9',
      email: 'leak@example.com',
      extra: 'ignored',
    }));
    const result = await clinicalRecordsAdapter.adapterRequest(
      'vendor-x',
      {},
      { clinicId: 'clinic-1' }
    );
    expect(result.request.doctorId).toBe('doc-9');
    expect(result.request.email).toBeUndefined();
    expect(result.request.extra).toBeUndefined();
    expect(result.dropped).toContain('email');
  });
});

describe('региональные флаги гостевого сценария', () => {
  const { assertEnabled, describeFor } = require('../src/regional/policyEngine');

  test('неизвестная юрисдикция не выдаёт QR (fail-closed)', async () => {
    models.Doctor.findByPk.mockResolvedValue(ACTIVE_DOCTOR);
    await expect(
      guestAccess.issueInvite({ doctorId: 'doc-1', source: 'doctor_qr', jurisdiction: 'us' })
    ).rejects.toMatchObject({ status: 403, code: 'POLICY_DENIED' });
    expect(models.ChatInvite.create).not.toHaveBeenCalled();
  });

  test('в профиле ru гостевой доступ включён, импорт из МИС — выключен', () => {
    expect(assertEnabled('ru', 'guest_access').value).toBe(1);
    expect(() => assertEnabled('ru', 'clinical_record_import')).toThrow(/Импорт записи/);
  });

  test('снапшот политик показывает оба флага клиенту', () => {
    const snapshot = describeFor('ru');
    expect(snapshot.categories.guest_access.current).toBe(1);
    expect(snapshot.categories.clinical_record_import.current).toBe(0);
    expect(snapshot.categories.guest_access.allowedRange).toEqual({ min: 0, max: 1 });
  });
});

describe('ключи устройства гостя', () => {
  const { guestKeyScope } = require('../src/middleware/guestScope');
  const guest = { id: 'guest-1', isGuest: true };
  const full = { id: 'user-1', isGuest: false };

  function call(req) {
    const next = jest.fn();
    guestKeyScope()({ ...req, user: req.user }, {}, next);
    return next;
  }

  test('гость публикует свою identity-пару и одноразовые ключи', () => {
    expect(call({ method: 'POST', path: '/', user: guest })).toHaveBeenCalledWith();
    expect(call({ method: 'POST', path: '/olm', user: guest })).toHaveBeenCalledWith();
    expect(call({ method: 'GET', path: '/olm/key-1/otk-count', user: guest })).toHaveBeenCalledWith();
  });

  test('список, отзыв, бэкап и подтверждения устройств для гостя закрыты', () => {
    for (const req of [
      { method: 'GET', path: '/', user: guest },
      { method: 'DELETE', path: '/key-1', user: guest },
      { method: 'PUT', path: '/backup/key-1', user: guest },
      { method: 'GET', path: '/backup', user: guest },
      { method: 'POST', path: '/verifications', user: guest },
    ]) {
      const err = call(req).mock.calls[0][0];
      expect(err).toMatchObject({ status: 403, code: 'GUEST_SCOPE_LIMITED' });
    }
  });

  test('неизвестный маршрут закрыт по умолчанию, а полный аккаунт проходит весь реестр', () => {
    const err = call({ method: 'PUT', path: '/olm', user: guest }).mock.calls[0][0];
    expect(err).toMatchObject({ status: 403 });
    expect(call({ method: 'GET', path: '/', user: full })).toHaveBeenCalledWith();
    expect(call({ method: 'DELETE', path: '/key-1', user: full })).toHaveBeenCalledWith();
  });
});
