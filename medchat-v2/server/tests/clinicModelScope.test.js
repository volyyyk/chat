'use strict';

const { Sequelize, DataTypes } = require('sequelize');
const defineClinic = require('../src/models/Clinic');

const sequelize = new Sequelize('postgres://test:test@127.0.0.1:5432/test', {
  logging: false,
  dialect: 'postgres',
});

const Clinic = defineClinic(sequelize, DataTypes);

afterAll(async () => {
  await sequelize.close();
});

describe('Clinic model default scope', () => {
  const secrets = ['yooMoneySecretKey', 'tinkoffPassword', 'stripeSecretKey'];

  test('excludes payment credentials from reads', () => {
    expect(Clinic.options.defaultScope.attributes.exclude).toEqual(
      expect.arrayContaining(secrets)
    );
  });

  test('toJSON() never exposes payment credentials', () => {
    const clinic = Clinic.build({
      name: 'Clinic',
      yooMoneySecretKey: 'ym-secret',
      tinkoffPassword: 'tinkoff-secret',
      stripeSecretKey: 'sk_live_secret',
      yooMoneyShopId: 'shop-1',
    });

    const json = clinic.toJSON();
    for (const field of secrets) {
      expect(json).not.toHaveProperty(field);
    }
    expect(json.yooMoneyShopId).toBe('shop-1');
  });
});
