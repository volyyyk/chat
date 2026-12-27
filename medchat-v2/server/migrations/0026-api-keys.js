'use strict';

module.exports = {
  async up(queryInterface, Sequelize) {
    await queryInterface.createTable('api_keys', {
      id: { type: Sequelize.UUID, defaultValue: Sequelize.UUIDV4, primaryKey: true, allowNull: false },
      name: { type: Sequelize.STRING(120), allowNull: false },
      key_prefix: { type: Sequelize.STRING(20), allowNull: false, unique: true },
      key_hash: { type: Sequelize.STRING(64), allowNull: false, unique: true },
      owner_user_id: {
        type: Sequelize.UUID,
        allowNull: false,
        references: { model: 'users', key: 'id' },
        onDelete: 'CASCADE',
      },
      scopes: { type: Sequelize.JSONB, allowNull: false, defaultValue: ['read'] },
      last_used_at: { type: Sequelize.DATE, allowNull: true },
      revoked_at: { type: Sequelize.DATE, allowNull: true },
      expires_at: { type: Sequelize.DATE, allowNull: true },
      created_at: { type: Sequelize.DATE, allowNull: false },
      updated_at: { type: Sequelize.DATE, allowNull: false },
    });
    await queryInterface.addIndex('api_keys', ['owner_user_id'], { name: 'api_keys_owner_idx' });
    await queryInterface.addIndex('api_keys', ['key_hash'], { name: 'api_keys_hash_idx' });
  },
  async down(queryInterface) {
    await queryInterface.dropTable('api_keys');
  },
};
