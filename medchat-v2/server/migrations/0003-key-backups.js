'use strict';

/**
 * Encrypted per-device key backups: one opaque blob per user and keyId.
 * The server stores no passphrase and no plaintext key material.
 */
module.exports = {
  async up(queryInterface, Sequelize) {
    await queryInterface.createTable('key_backups', {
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
        onUpdate: 'CASCADE',
      },
      key_id: { type: Sequelize.STRING(64), allowNull: false },
      version: { type: Sequelize.INTEGER, allowNull: false, defaultValue: 1 },
      kdf: { type: Sequelize.STRING(32), allowNull: false },
      kdf_iterations: { type: Sequelize.INTEGER, allowNull: false },
      salt: { type: Sequelize.STRING(88), allowNull: false },
      nonce: { type: Sequelize.STRING(32), allowNull: false },
      ciphertext: { type: Sequelize.TEXT, allowNull: false },
      created_at: { type: Sequelize.DATE, allowNull: false },
      updated_at: { type: Sequelize.DATE, allowNull: false },
      // Global define options enable paranoid mode; backups are hard-deleted
      // on purpose, but the column keeps the table consistent with the rest.
      deleted_at: { type: Sequelize.DATE, allowNull: true },
    });

    await queryInterface.addIndex('key_backups', ['user_id', 'key_id'], {
      unique: true,
      name: 'key_backups_user_id_key_id_unique',
    });
  },

  async down(queryInterface) {
    await queryInterface.dropTable('key_backups');
  },
};
