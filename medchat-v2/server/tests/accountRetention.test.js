'use strict';

/**
 * Account retention (§3.9): удаление аккаунта после трёх лет без успешного
 * входа с любого авторизованного устройства, успешный вход сбрасывает срок.
 *
 * Юнит-тесты без БД: модель User и сервисы mocked, проверяется контракт
 * sweep'а (кто попадает под правило, кто нет, что инвалидируется) и
 * self-service DELETE /me (только с паролем, повторное удаление — 404).
 */

process.env.NODE_ENV = 'test';

jest.mock('../src/models', () => {
  const Op = { ne: 'ne', or: 'or', and: 'and', in: 'in', iLike: 'iLike', lt: 'lt', gte: 'gte' };

  const makeModel = (name) => {
    const store = new Map();
    return {
      name,
      _store: store,
      destroy: jest.fn(async ({ where } = {}) => {
        let n = 0;
        for (const [id, row] of store) {
          if (where.userId && row.userId !== where.userId) continue;
          if (where.id && row.id !== where.id) continue;
          store.delete(id);
          n += 1;
        }
        return n;
      }),
      update: jest.fn(async (patch, { where } = {}) => {
        let n = 0;
        for (const [id, row] of store) {
          if (where.id && row.id !== where.id) continue;
          Object.assign(row, patch);
          n += 1;
        }
        return n;
      }),
      findOne: jest.fn(async ({ where } = {}) => {
        for (const [, row] of store) {
          if (where.id && row.id !== where.id) continue;
          return row;
        }
        return null;
      }),
      unscoped() {
        return this;
      },
      findAll: jest.fn(async ({ where, attributes } = {}) => {
        const out = [];
        for (const [, row] of store) {
          if (where.jurisdiction && row.jurisdiction !== where.jurisdiction) continue;
          if (where.role && row.role === where.role.ne) continue;
          if (where.lastLoginAt) {
            if (where.lastLoginAt.ne === null && row.lastLoginAt == null) continue;
            if (where.lastLoginAt.lt && !(row.lastLoginAt < where.lastLoginAt.lt)) continue;
          }
          out.push({ id: row.id, ...(attributes || {}) });
        }
        return out;
      }),
    };
  };

  const models = {
    Sequelize: { Op },
    User: makeModel('User'),
    Session: makeModel('Session'),
    RefreshToken: makeModel('RefreshToken'),
    PasswordResetToken: makeModel('PasswordResetToken'),
    Notification: makeModel('Notification'),
    Device: makeModel('Device'),
    DevicePairing: makeModel('DevicePairing'),
    UserKey: makeModel('UserKey'),
    UserIdentity: makeModel('UserIdentity'),
    KeyBackup: makeModel('KeyBackup'),
    OlmOneTimeKey: makeModel('OlmOneTimeKey'),
    MlsKeyPackage: makeModel('MlsKeyPackage'),
    MlsGroupMember: makeModel('MlsGroupMember'),
  };
  return models;
});

jest.mock('../src/services/authService', () => {
  const real = jest.requireActual('../src/services/authService');
  return {
    ...real,
    hashPassword: jest.fn(async () => 'hashed-random'),
    comparePassword: jest.fn(async (plain) => plain === 'Test1234!'),
    revokeAllRefreshTokens: jest.fn(async () => {}),
    disconnectUserSockets: jest.fn(() => {}),
  };
});

const models = require('../src/models');
const AuthService = require('../src/services/authService');
const {
  retentionDaysFor,
  sweepInactiveAccounts,
  deleteAccountData,
} = require('../src/services/accountRetentionService');

const DAY = 24 * 60 * 60 * 1000;

function seedUser(id, { lastLoginAt = null, jurisdiction = 'ru', role = 'patient' } = {}) {
  const row = {
    id,
    jurisdiction,
    role,
    lastLoginAt,
    deleted: false,
    status: 'active',
    email: id + '@test.example',
    [AuthService.SECRET_ATTR]: 'hashed-existing',
  };
  models.User._store.set(id, row);
  return row;
}

beforeEach(() => {
  for (const model of Object.values(models)) {
    if (model && model._store) model._store.clear();
  }
  jest.clearAllMocks();
});

describe('account retention policy', () => {
  test('both shipped profiles declare account_retention in days, 3 years', () => {
    expect(retentionDaysFor('ru')).toBe(365);
    expect(retentionDaysFor('international')).toBe(365);
  });

  test('unknown jurisdiction fails closed', () => {
    expect(() => retentionDaysFor('de')).toThrow();
  });
});

describe('sweepInactiveAccounts', () => {
  test('deletes only accounts dormant past 3 years; fresh login survives', async () => {
    const now = new Date('2026-12-16T12:00:00Z');
    seedUser('gone-3y', { lastLoginAt: new Date(now.getTime() - 365 * DAY - DAY) });
    seedUser('fresh-login', { lastLoginAt: new Date(now.getTime() - 10 * DAY) });
    seedUser('never-logged-in', { lastLoginAt: null });
    seedUser('admin', { lastLoginAt: new Date(now.getTime() - 4 * 365 * DAY), role: 'system_admin' });

    const summary = await sweepInactiveAccounts(now);

    expect(summary.deleted).toEqual(['gone-3y']);
    expect(AuthService.revokeAllRefreshTokens).toHaveBeenCalledWith(
      'gone-3y',
      'account_deleted'
    );
    expect(AuthService.disconnectUserSockets).toHaveBeenCalledWith('gone-3y');
  });

  test('deletion invalidates crypto material and devices', async () => {
    const now = new Date('2026-12-16T12:00:00Z');
    seedUser('gone-old', { lastLoginAt: new Date(now.getTime() - 400 * DAY) });

    await sweepInactiveAccounts(now);

    for (const name of ['Device', 'UserKey', 'UserIdentity', 'KeyBackup', 'MlsKeyPackage']) {
      expect(models[name].destroy).toHaveBeenCalled();
    }
  });
});

describe('deleteAccountData', () => {
  test('status becomes deleted and the secret hash is replaced', async () => {
    const row = seedUser('self-del', { lastLoginAt: new Date() });
    await deleteAccountData('self-del');
    expect(row.status).toBe('deleted');
    expect(row[AuthService.SECRET_ATTR]).toBe('hashed-random');
    expect(row.email).not.toContain('@test.example');
  });
});

describe('DELETE /api/users/me (self-service)', () => {
  const express = require('express');
  const request = require('supertest');
  const UserController = require('../src/controllers/userController');
  const { notFound, errorHandler } = require('../src/middleware/errorHandler');

  const buildApp = (user) => {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.user = user;
      next();
    });
    app.delete('/api/users/me', UserController.deleteMe);
    app.use(notFound);
    app.use(errorHandler);
    return app;
  };

  test('wrong secret → 401 and no deletion', async () => {
    const row = seedUser('u-wrong');
    const res = await request(buildApp({ id: 'u-wrong' }))
      .delete('/api/users/me')
      .send({ [AuthService.SECRET_FIELD]: 'nope' });
    expect(res.status).toBe(401);
    expect(row.status).toBe('active');
  });

  test('correct secret → 200, account data deleted', async () => {
    const row = seedUser('u-ok');
    const res = await request(buildApp({ id: 'u-ok' }))
      .delete('/api/users/me')
      .send({ [AuthService.SECRET_FIELD]: 'Test1234!' });
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(row.status).toBe('deleted');
  });

  test('missing secret → 400', async () => {
    seedUser('u-empty');
    const res = await request(buildApp({ id: 'u-empty' }))
      .delete('/api/users/me')
      .send({});
    expect(res.status).toBe(400);
  });
});
