'use strict';

/**
 * Safety-number confirmations between devices.
 *
 * One row = "user A, from device keyId K, confirmed that peer device T holds
 * the identity key it advertises". Purely additive: no existing table, column
 * or key is touched, so v1/v2 clients keep working.
 */

/** @type {import('sequelize').Migration} */
module.exports = {
  async up(queryInterface, Sequelize) {
    const tables = await queryInterface.showAllTables();
    if (tables.includes('device_verifications')) return;

    await queryInterface.createTable('device_verifications', {
      id: {
        type: Sequelize.UUID,
        defaultValue: Sequelize.UUIDV4,
        primaryKey: true,
        allowNull: false,
      },
      user_id: {
        type: Sequelize.UUID,
        allowNull: false,
        references: { model: 'users', key: 'id' },
        onDelete: 'CASCADE',
      },
      key_id: { type: Sequelize.STRING(255), allowNull: false },
      target_user_id: {
        type: Sequelize.UUID,
        allowNull: false,
        references: { model: 'users', key: 'id' },
        onDelete: 'CASCADE',
      },
      target_key_id: { type: Sequelize.STRING(255), allowNull: false },
      safety_number: { type: Sequelize.STRING(120), allowNull: false },
      method: {
        type: Sequelize.ENUM('qr', 'numeric', 'manual'),
        allowNull: false,
        defaultValue: 'manual',
      },
      verified_at: {
        type: Sequelize.DATE,
        allowNull: false,
        defaultValue: Sequelize.fn('now'),
      },
      created_at: {
        type: Sequelize.DATE,
        allowNull: false,
        defaultValue: Sequelize.fn('now'),
      },
      updated_at: {
        type: Sequelize.DATE,
        allowNull: false,
        defaultValue: Sequelize.fn('now'),
      },
    });

    await queryInterface.addIndex(
      'device_verifications',
      ['user_id', 'key_id', 'target_key_id'],
      { unique: true, name: 'device_verifications_owner_target_unique' }
    );
    await queryInterface.addIndex('device_verifications', ['target_user_id'], {
      name: 'device_verifications_target_user',
    });
  },

  async down(queryInterface) {
    await queryInterface.dropTable('device_verifications');
  },
};
