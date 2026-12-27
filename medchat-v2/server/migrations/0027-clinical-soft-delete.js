'use strict';

const TABLES = ['vitals', 'waiting_room_entries', 'insurance_claims', 'api_keys'];

module.exports = {
  async up(queryInterface, Sequelize) {
    for (const table of TABLES) {
      await queryInterface.addColumn(table, 'deleted_at', {
        type: Sequelize.DATE,
        allowNull: true,
      });
    }
  },
  async down(queryInterface) {
    for (const table of TABLES) {
      await queryInterface.removeColumn(table, 'deleted_at');
    }
  },
};
