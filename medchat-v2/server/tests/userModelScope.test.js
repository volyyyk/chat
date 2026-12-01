'use strict';

const { Sequelize, DataTypes } = require('sequelize');
const defineUser = require('../src/models/User');

const sequelize = new Sequelize('postgres://test:test@127.0.0.1:5432/test', {
  logging: false,
  dialect: 'postgres',
});

const User = defineUser(sequelize, DataTypes);

afterAll(async () => {
  await sequelize.close();
});

describe('User model default scope', () => {
  test('excludes credentials from every serialized include', () => {
    const excluded = User.options.defaultScope.attributes.exclude;
    expect(excluded).toEqual(
      expect.arrayContaining(['passwordHash', 'twoFactorSecret', 'privateKey'])
    );
  });

  test('build()/toJSON() never expose credentials or the identity private key', () => {
    const user = User.build({
      email: 'patient@example.com',
      passwordHash: 'hash',
      twoFactorSecret: 'seed',
      privateKey: 'encrypted-key',
    });

    expect(user.toJSON()).not.toHaveProperty('passwordHash');
    expect(user.toJSON()).not.toHaveProperty('twoFactorSecret');
    expect(user.toJSON()).not.toHaveProperty('privateKey');
  });
});
