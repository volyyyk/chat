'use strict';

jest.mock('../src/models', () => ({
  Clinic: { findByPk: jest.fn(), findAndCountAll: jest.fn() },
}));
jest.mock('../src/utils/logger', () => ({ info: jest.fn(), warn: jest.fn() }));

const models = require('../src/models');
const ClinicController = require('../src/controllers/clinicController');

const SECRETS = {
  yooMoneySecretKey: 'ym-secret',
  tinkoffPassword: 'tinkoff-secret',
  stripeSecretKey: 'sk_live_secret',
};

function clinicRow(overrides = {}) {
  const row = {
    id: 'clinic-1',
    name: 'Test Clinic',
    adminId: 'admin-1',
    yooMoneyShopId: 'shop-1',
    tinkoffTerminalKey: 'terminal-1',
    stripePublishableKey: 'pk_live_public',
    ...SECRETS,
    update: jest.fn().mockResolvedValue(undefined),
    ...overrides,
  };
  row.toJSON = () => {
    const { update, toJSON, ...data } = row;
    return { ...data };
  };
  return row;
}

function callController(method, req) {
  const res = { json: jest.fn(), status: jest.fn().mockReturnThis() };
  const next = jest.fn();
  return ClinicController[method](req, res, next).then(() => ({ res, next }));
}

describe('ClinicController does not expose payment credentials', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  test('getById hides secrets from clinic members but keeps public identifiers', async () => {
    models.Clinic.findByPk.mockResolvedValue(clinicRow());

    const { res, next } = await callController('getById', {
      params: { id: 'clinic-1' },
      user: { id: 'doctor-1', role: 'doctor', clinicId: 'clinic-1' },
    });

    expect(next).not.toHaveBeenCalled();
    const payload = res.json.mock.calls[0][0];
    for (const field of Object.keys(SECRETS)) {
      expect(payload[field]).toBeUndefined();
    }
    expect(payload.yooMoneyShopId).toBe('shop-1');
    expect(payload.stripePublishableKey).toBe('pk_live_public');
  });

  test('updateSettings accepts secrets but does not echo them back', async () => {
    const clinic = clinicRow();
    models.Clinic.findByPk.mockResolvedValue(clinic);

    const { res } = await callController('updateSettings', {
      params: { id: 'clinic-1' },
      body: { stripeSecretKey: 'sk_live_new', workingHours: '9-18' },
      user: { id: 'admin-1', role: 'clinic_admin' },
    });

    expect(clinic.update).toHaveBeenCalledWith(expect.objectContaining({
      stripeSecretKey: 'sk_live_new',
      workingHours: '9-18',
    }));
    const payload = res.json.mock.calls[0][0];
    expect(payload.stripeSecretKey).toBeUndefined();
    expect(payload.tinkoffPassword).toBeUndefined();
  });

  test('list hides secrets from every clinic in the page', async () => {
    models.Clinic.findAndCountAll.mockResolvedValue({
      rows: [clinicRow(), clinicRow({ id: 'clinic-2' })],
      count: 2,
    });

    const { res } = await callController('list', {
      validatedData: { page: 1, limit: 20 },
      user: { id: 'sys-1', role: 'system_admin' },
    });

    const payload = res.json.mock.calls[0][0];
    expect(payload.data).toHaveLength(2);
    for (const row of payload.data) {
      for (const field of Object.keys(SECRETS)) {
        expect(row[field]).toBeUndefined();
      }
    }
  });
});
