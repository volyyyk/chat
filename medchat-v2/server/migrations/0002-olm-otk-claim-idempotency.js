'use strict';

module.exports = {
  async up(queryInterface, Sequelize) {
    await queryInterface.addColumn('olm_one_time_keys', 'claim_id', {
      type: Sequelize.STRING(64),
      allowNull: true,
    });
    await queryInterface.addColumn('olm_one_time_keys', 'claimed_identity_key', {
      type: Sequelize.TEXT,
      allowNull: true,
    });
    await queryInterface.addIndex(
      'olm_one_time_keys',
      ['user_id', 'key_id', 'claim_id'],
      { unique: true, name: 'olm_one_time_keys_claim_id_unique' }
    );
  },

  async down(queryInterface) {
    await queryInterface.removeIndex('olm_one_time_keys', 'olm_one_time_keys_claim_id_unique');
    await queryInterface.removeColumn('olm_one_time_keys', 'claimed_identity_key');
    await queryInterface.removeColumn('olm_one_time_keys', 'claim_id');
  },
};
